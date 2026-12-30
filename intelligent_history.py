"""Short-lived persistence for intelligent-generation history."""

from __future__ import annotations

import asyncio
import json
import logging
import os
from collections.abc import Iterator
from contextlib import suppress
from dataclasses import asdict, dataclass, replace
from datetime import date, datetime, timedelta, timezone, tzinfo
from pathlib import Path
from stat import S_ISREG
from tempfile import NamedTemporaryFile
from typing import Callable, Literal


HistoryKind = Literal["interrupt", "mute", "proxy_mute"]
HistorySource = Literal["runtime", "manual_test"]
HistoryOutcome = Literal["success", "fallback", "failed"]
HistoryWindow = Literal["day", "24h", "2d", "3d", "7d"]

RETENTION = timedelta(days=7)
RETENTION_MS = int(RETENTION.total_seconds() * 1000)
DEFAULT_PAGE_SIZE = 50
MAX_PAGE_SIZE = 100


class HistoryStorageError(RuntimeError):
    """Raised when a history operation cannot safely complete."""


@dataclass(frozen=True, slots=True)
class IntelligentActionRecord:
    """One intelligent generation attempt and its displayable details."""

    occurred_at_ms: int
    kind: HistoryKind
    source: HistorySource
    outcome: HistoryOutcome
    provider_id: str | None
    model: str
    group_id: str | None
    mute_duration_seconds: int | None
    latency_ms: int
    failure_code: str | None = None
    message_text: str | None = None
    prompt: str | None = None
    completion: str | None = None
    repeat_user_count: int | None = None
    id: int | None = None

    def to_dict(self) -> dict[str, object]:
        """Return a JSON-serializable history record."""
        return asdict(self)


@dataclass(frozen=True, slots=True)
class HistoryPage:
    """A bounded windowed view of persisted intelligent actions."""

    window: HistoryWindow
    start_at_ms: int
    end_at_ms: int
    timezone_name: str
    start_display: str
    end_display: str
    summary: dict[str, int]
    page: int
    page_size: int
    total_pages: int
    records: tuple[IntelligentActionRecord, ...]

    def to_dict(self) -> dict[str, object]:
        """Return the public Page API representation."""
        return {
            "range": {
                "window": self.window,
                "start_at_ms": self.start_at_ms,
                "end_at_ms": self.end_at_ms,
                "timezone": self.timezone_name,
                "start_display": self.start_display,
                "end_display": self.end_display,
            },
            "summary": self.summary,
            "pagination": {
                "page": self.page,
                "page_size": self.page_size,
                "total": self.summary["total"],
                "total_pages": self.total_pages,
            },
            "records": [record.to_dict() for record in self.records],
        }


class IntelligentHistoryStore:
    """Persist short-lived intelligent action history in daily JSON Lines files."""

    _VALID_KINDS = frozenset(("interrupt", "mute", "proxy_mute"))
    _LEGACY_KINDS = {"repeat": "interrupt"}
    _VALID_SOURCES = frozenset(("runtime", "manual_test"))
    _VALID_OUTCOMES = frozenset(("success", "fallback", "failed"))
    _VALID_WINDOWS = frozenset(("day", "24h", "2d", "3d", "7d"))
    _FILE_PREFIX = "intelligent_history-"
    _FILE_SUFFIX = ".jsonl"
    _ID_STRIDE = 1_000_000_000

    def __init__(
        self,
        data_dir: Path | str,
        *,
        clock: Callable[[], datetime] | None = None,
        local_timezone: tzinfo | None = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self._local_timezone = local_timezone
        self._lock = asyncio.Lock()
        self._initialized = False
        self._last_ids: dict[Path, int] = {}

    async def initialize(self) -> int:
        """Create the data directory and remove strictly expired records."""
        async with self._lock:
            now_ms = self._now_ms()
            deleted = await self._run_sync(self._initialize_sync, now_ms)
            self._initialized = True
            return deleted

    async def append(self, record: IntelligentActionRecord) -> IntelligentActionRecord:
        """Persist one validated history record."""
        self._validate_record(record)
        async with self._lock:
            self._require_initialized()
            return await self._run_sync(self._append_sync, record)

    async def clear(self) -> int:
        """Delete every persisted intelligent action record."""
        async with self._lock:
            self._require_initialized()
            return await self._run_sync(self._clear_sync)

    async def query(
        self,
        *,
        window: HistoryWindow,
        kind: HistoryKind | None = None,
        page: int = 1,
        page_size: int = DEFAULT_PAGE_SIZE,
    ) -> HistoryPage:
        """Return a bounded newest-first page and full-window summary counts."""
        self._validate_query(window=window, kind=kind, page=page, page_size=page_size)
        async with self._lock:
            self._require_initialized()
            now = self._now()
            start_at_ms, end_at_ms, timezone_name, display_timezone = (
                self._window_bounds(window, now)
            )
            summary, page, total_pages, records = await self._run_sync(
                self._query_sync,
                start_at_ms,
                end_at_ms,
                kind,
                page,
                page_size,
            )
        return HistoryPage(
            window=window,
            start_at_ms=start_at_ms,
            end_at_ms=end_at_ms,
            timezone_name=timezone_name,
            start_display=self._format_range_timestamp(
                start_at_ms,
                display_timezone,
            ),
            end_display=self._format_range_timestamp(
                end_at_ms,
                display_timezone,
            ),
            summary=summary,
            page=page,
            page_size=page_size,
            total_pages=total_pages,
            records=records,
        )

    async def purge_expired(self) -> int:
        """Delete only records strictly older than the rolling seven-day cutoff."""
        async with self._lock:
            self._require_initialized()
            cutoff_at_ms = self._now_ms() - RETENTION_MS
            return await self._run_sync(self._purge_sync, cutoff_at_ms)

    async def _run_sync(self, function, *args):
        """Keep the store lock held until a started filesystem worker has settled."""
        worker = asyncio.create_task(asyncio.to_thread(function, *args))
        was_cancelled = False
        while not worker.done():
            try:
                await asyncio.shield(worker)
            except asyncio.CancelledError:
                was_cancelled = True
        result = worker.result()
        if was_cancelled:
            raise asyncio.CancelledError
        return result

    def _now(self) -> datetime:
        now = self._clock()
        if not isinstance(now, datetime):
            raise HistoryStorageError("history clock must return datetime")
        if now.tzinfo is None:
            now = now.replace(tzinfo=timezone.utc)
        return now.astimezone(timezone.utc)

    def _now_ms(self) -> int:
        return int(self._now().timestamp() * 1000)

    def _window_bounds(
        self,
        window: HistoryWindow,
        now: datetime,
    ) -> tuple[int, int, str, tzinfo | None]:
        end_at_ms = int(now.timestamp() * 1000)
        if window == "day":
            if self._local_timezone is None:
                local_now = now.astimezone()
                local_start = datetime(
                    local_now.year,
                    local_now.month,
                    local_now.day,
                )
                start_at_ms = int(local_start.timestamp() * 1000)
                return (
                    start_at_ms,
                    end_at_ms,
                    local_now.tzname() or "local",
                    None,
                )
            local_now = now.astimezone(self._local_timezone)
            local_start = local_now.replace(
                hour=0,
                minute=0,
                second=0,
                microsecond=0,
            )
            start_at_ms = int(local_start.astimezone(timezone.utc).timestamp() * 1000)
            return (
                start_at_ms,
                end_at_ms,
                local_now.tzname() or str(self._local_timezone),
                self._local_timezone,
            )
        days = {"24h": 1, "2d": 2, "3d": 3, "7d": 7}[window]
        start_at_ms = end_at_ms - int(timedelta(days=days).total_seconds() * 1000)
        return start_at_ms, end_at_ms, "UTC", timezone.utc

    @staticmethod
    def _format_range_timestamp(
        timestamp_ms: int,
        display_timezone: tzinfo | None,
    ) -> str:
        """Format a range boundary in the same zone used for its query."""
        instant = datetime.fromtimestamp(timestamp_ms / 1000, timezone.utc)
        return instant.astimezone(display_timezone).isoformat(timespec="seconds")

    def _local_datetime(self, timestamp_ms: int) -> datetime:
        instant = datetime.fromtimestamp(timestamp_ms / 1000, timezone.utc)
        if self._local_timezone is None:
            return instant.astimezone()
        return instant.astimezone(self._local_timezone)

    def _record_path(self, timestamp_ms: int) -> Path:
        day = self._local_datetime(timestamp_ms).date().isoformat()
        return self.data_dir / f"{self._FILE_PREFIX}{day}{self._FILE_SUFFIX}"

    @staticmethod
    def _is_history_file(path: Path) -> bool:
        try:
            info = path.lstat()
        except FileNotFoundError:
            return False
        return S_ISREG(info.st_mode) and info.st_nlink == 1

    def _history_paths(self) -> Iterator[tuple[Path, date]]:
        with suppress(FileNotFoundError):
            for path in self.data_dir.iterdir():
                if not path.match(f"{self._FILE_PREFIX}????-??-??{self._FILE_SUFFIX}"):
                    continue
                try:
                    day = date.fromisoformat(path.stem.removeprefix(self._FILE_PREFIX))
                except ValueError:
                    continue
                if path.name != f"{self._FILE_PREFIX}{day}{self._FILE_SUFFIX}":
                    continue
                if self._is_history_file(path):
                    yield path, day

    def _paths_for_range(self, start_at_ms: int, end_at_ms: int) -> list[Path]:
        day = self._local_datetime(start_at_ms).date()
        end_day = self._local_datetime(end_at_ms).date()
        paths: list[Path] = []
        while day <= end_day:
            path = self.data_dir / (
                f"{self._FILE_PREFIX}{day.isoformat()}{self._FILE_SUFFIX}"
            )
            if self._is_history_file(path):
                paths.append(path)
            day += timedelta(days=1)
        return paths

    def _initialize_sync(self, now_ms: int) -> int:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        return self._purge_sync(now_ms - RETENTION_MS)

    @staticmethod
    def _open_history_file(path: Path, mode: str):
        """Reject links so recovery never appends to an unrelated file."""
        if path.is_symlink():
            raise HistoryStorageError(f"refusing history symlink {path.name}")

        def open_regular(name: str, flags: int) -> int:
            fd = os.open(name, flags | getattr(os, "O_NOFOLLOW", 0), 0o600)
            try:
                info = os.fstat(fd)
                if not S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise HistoryStorageError(f"refusing linked history {path.name}")
            except BaseException:
                os.close(fd)
                raise
            return fd

        return open(path, mode, opener=open_regular)

    def _append_sync(self, record: IntelligentActionRecord) -> IntelligentActionRecord:
        """Append one line; a failed write truncates the file back to its old size."""
        path = self._record_path(record.occurred_at_ms)
        path.parent.mkdir(parents=True, exist_ok=True)
        last_id = self._last_ids.get(path)
        if last_id is None:
            last_id = self._local_datetime(record.occurred_at_ms).date().toordinal()
            last_id *= self._ID_STRIDE
            if path.exists():
                base = last_id
                for index, row in enumerate(self._read_records_sync(path), start=1):
                    last_id = max(last_id, base + index, row.id or 0)
        persisted = replace(record, id=last_id + 1)
        payload = (self._serialize_record(persisted) + "\n").encode("utf-8")
        try:
            with self._open_history_file(path, "a+b") as output:
                original_size = output.tell()
                try:
                    # 崩溃可能留下没有换行符的尾行，不能把新记录拼到它后面。
                    if original_size:
                        output.seek(-1, os.SEEK_END)
                        if output.read(1) != b"\n":
                            output.write(b"\n")
                    output.write(payload)
                    output.flush()
                    os.fsync(output.fileno())
                except OSError:
                    output.truncate(original_size)
                    raise
        except OSError as exc:
            raise HistoryStorageError(f"unable to append {path.name}") from exc
        self._last_ids[path] = last_id + 1
        return persisted

    def _query_sync(
        self,
        start_at_ms: int,
        end_at_ms: int,
        kind: HistoryKind | None,
        page: int,
        page_size: int,
    ) -> tuple[dict[str, int], int, int, tuple[IntelligentActionRecord, ...]]:
        summary = {
            "total": 0,
            "interrupt": 0,
            "mute": 0,
            "proxy_mute": 0,
            "success": 0,
            "fallback": 0,
            "failed": 0,
        }
        matching: list[IntelligentActionRecord] = []
        for path in self._paths_for_range(start_at_ms, end_at_ms):
            for record in self._read_records_sync(path):
                if not start_at_ms <= record.occurred_at_ms <= end_at_ms:
                    continue
                if kind is not None and record.kind != kind:
                    continue
                summary["total"] += 1
                summary[record.kind] += 1
                summary[record.outcome] += 1
                matching.append(record)
        matching.sort(
            key=lambda record: (record.occurred_at_ms, record.id or 0),
            reverse=True,
        )
        # A rolling window can lose its last page between two requests.
        total_pages = max(1, (len(matching) + page_size - 1) // page_size)
        page = min(page, total_pages)
        offset = (page - 1) * page_size
        return summary, page, total_pages, tuple(matching[offset : offset + page_size])

    def _clear_sync(self) -> int:
        self._last_ids.clear()
        deleted = 0
        for path, _ in self._history_paths():
            deleted += sum(1 for _ in self._read_records_sync(path))
            self._delete_file_sync(path)
        return deleted

    def _purge_sync(self, cutoff_at_ms: int) -> int:
        cutoff_day = self._local_datetime(cutoff_at_ms).date()
        deleted = 0
        for path, day in self._history_paths():
            retained = []
            expired = 0
            for line, record in self._read_rows_sync(path):
                # 损坏或未知版本的行保留原文，直到整个文件日期超出保留期。
                is_expired = (
                    day < cutoff_day
                    if record is None
                    else record.occurred_at_ms < cutoff_at_ms
                )
                if is_expired:
                    expired += 1
                else:
                    retained.append(line)
            deleted += expired
            if not retained:
                self._last_ids.pop(path, None)
                self._delete_file_sync(path)
            elif expired:
                self._rewrite_records_sync(path, retained)
        return deleted

    def _read_records_sync(self, path: Path) -> Iterator[IntelligentActionRecord]:
        for _, record in self._read_rows_sync(path):
            if record is not None:
                yield record

    def _read_rows_sync(
        self, path: Path
    ) -> Iterator[tuple[bytes, IntelligentActionRecord | None]]:
        try:
            with self._open_history_file(path, "rb") as source:
                for line_number, line in enumerate(source, start=1):
                    if not line.strip():
                        continue
                    try:
                        record = self._record_from_dict(json.loads(line))
                        self._validate_record(record)
                    except (KeyError, TypeError, ValueError, RecursionError):
                        logging.getLogger(__name__).warning(
                            "Skipping invalid history record in %s line %d",
                            path.name,
                            line_number,
                        )
                        record = None
                    yield line, record
        except OSError as exc:
            raise HistoryStorageError(f"unable to read {path.name}") from exc

    @classmethod
    def _record_from_dict(cls, payload: object) -> IntelligentActionRecord:
        if not isinstance(payload, dict):
            raise ValueError("history record must be a JSON object")
        kind = payload["kind"]
        return IntelligentActionRecord(
            occurred_at_ms=payload["occurred_at_ms"],
            kind=cls._LEGACY_KINDS.get(kind, kind),
            source=payload["source"],
            outcome=payload["outcome"],
            provider_id=payload.get("provider_id"),
            model=payload["model"],
            group_id=payload.get("group_id"),
            mute_duration_seconds=payload.get("mute_duration_seconds"),
            latency_ms=payload["latency_ms"],
            failure_code=payload.get("failure_code"),
            message_text=payload.get("message_text"),
            prompt=payload.get("prompt"),
            completion=payload.get("completion"),
            repeat_user_count=payload.get("repeat_user_count"),
            id=payload.get("id"),
        )

    @staticmethod
    def _serialize_record(record: IntelligentActionRecord) -> str:
        return json.dumps(
            record.to_dict(),
            ensure_ascii=False,
            separators=(",", ":"),
        )

    def _rewrite_records_sync(
        self,
        path: Path,
        records: list[bytes],
    ) -> None:
        temporary_path = None
        try:
            with NamedTemporaryFile(dir=path.parent, delete=False) as output:
                temporary_path = Path(output.name)
                output.writelines(records)
            temporary_path.replace(path)
        except OSError as exc:
            if temporary_path is not None:
                with suppress(OSError):
                    temporary_path.unlink()
            raise HistoryStorageError(f"unable to rewrite {path.name}") from exc

    @staticmethod
    def _delete_file_sync(path: Path) -> None:
        try:
            path.unlink()
        except FileNotFoundError:
            return
        except OSError as exc:
            raise HistoryStorageError(f"unable to delete {path.name}") from exc

    def _require_initialized(self) -> None:
        if not self._initialized:
            raise HistoryStorageError("history store is not initialized")

    def _validate_record(self, record: IntelligentActionRecord) -> None:
        if record.kind not in self._VALID_KINDS:
            raise ValueError("invalid history kind")
        if record.source not in self._VALID_SOURCES:
            raise ValueError("invalid history source")
        if record.outcome not in self._VALID_OUTCOMES:
            raise ValueError("invalid history outcome")
        if not isinstance(record.occurred_at_ms, int) or isinstance(
            record.occurred_at_ms, bool
        ):
            raise ValueError("occurred_at_ms must be an integer")
        if not isinstance(record.latency_ms, int) or isinstance(
            record.latency_ms, bool
        ):
            raise ValueError("latency_ms must be an integer")
        if record.latency_ms < 0:
            raise ValueError("latency_ms must not be negative")
        if not isinstance(record.model, str):
            raise ValueError("model must be a string")
        if record.provider_id is not None and not isinstance(record.provider_id, str):
            raise ValueError("provider_id must be a string or None")
        if record.group_id is not None and not isinstance(record.group_id, str):
            raise ValueError("group_id must be a string or None")
        if record.mute_duration_seconds is not None:
            if not isinstance(record.mute_duration_seconds, int) or isinstance(
                record.mute_duration_seconds,
                bool,
            ):
                raise ValueError("mute_duration_seconds must be an integer or None")
            if record.mute_duration_seconds < 0:
                raise ValueError("mute_duration_seconds must not be negative")
        if record.failure_code is not None and not isinstance(record.failure_code, str):
            raise ValueError("failure_code must be a string or None")
        for field_name, value in (
            ("message_text", record.message_text),
            ("prompt", record.prompt),
            ("completion", record.completion),
        ):
            if value is not None and not isinstance(value, str):
                raise ValueError(f"{field_name} must be a string or None")
        if record.repeat_user_count is not None:
            if not isinstance(record.repeat_user_count, int) or isinstance(
                record.repeat_user_count,
                bool,
            ):
                raise ValueError("repeat_user_count must be an integer or None")
            if record.repeat_user_count < 0:
                raise ValueError("repeat_user_count must not be negative")
        if record.id is not None:
            if not isinstance(record.id, int) or isinstance(record.id, bool):
                raise ValueError("id must be an integer or None")
            if record.id < 1:
                raise ValueError("id must be positive")

    def _validate_query(
        self,
        *,
        window: HistoryWindow,
        kind: HistoryKind | None,
        page: int,
        page_size: int,
    ) -> None:
        if window not in self._VALID_WINDOWS:
            raise ValueError("invalid history window")
        if kind is not None and kind not in self._VALID_KINDS:
            raise ValueError("invalid history kind")
        if not isinstance(page, int) or isinstance(page, bool) or page < 1:
            raise ValueError("page must be a positive integer")
        if (
            not isinstance(page_size, int)
            or isinstance(page_size, bool)
            or not 1 <= page_size <= MAX_PAGE_SIZE
        ):
            raise ValueError(f"page_size must be between 1 and {MAX_PAGE_SIZE}")
