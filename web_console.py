"""复读机控制台的 Page Web API。

处理 LLM 供应商设置、生成测试和调用记录查询；路由注册与停机排空由插件负责。
"""

import asyncio
import inspect
from copy import deepcopy
from typing import TYPE_CHECKING, Any

from astrbot.api import logger
from astrbot.api.web import error_response, json_response, request

if __package__:
    from .intelligent_history import HistoryKind
    from .llm_client import (
        IntelligentGenerationResult,
        build_interrupt_prompt,
        build_mute_prompt,
        build_proxy_mute_prompt,
    )
    from .repeater_config import (
        CONFIG_SECTION_LLM_PROVIDER,
        LLM_API_BASE_MAX_LENGTH,
        LLM_API_KEY_MAX_LENGTH,
        LLM_MODE_ASTRBOT,
        LLM_MODE_OPENAI_COMPATIBLE,
        RepeaterSettings,
        build_settings,
        normalize_llm_api_base,
        normalize_llm_api_key,
        normalize_llm_mode,
        persist_config,
    )
else:
    from intelligent_history import HistoryKind
    from llm_client import (
        IntelligentGenerationResult,
        build_interrupt_prompt,
        build_mute_prompt,
        build_proxy_mute_prompt,
    )
    from repeater_config import (
        CONFIG_SECTION_LLM_PROVIDER,
        LLM_API_BASE_MAX_LENGTH,
        LLM_API_KEY_MAX_LENGTH,
        LLM_MODE_ASTRBOT,
        LLM_MODE_OPENAI_COMPATIBLE,
        RepeaterSettings,
        build_settings,
        normalize_llm_api_base,
        normalize_llm_api_key,
        normalize_llm_mode,
        persist_config,
    )

if TYPE_CHECKING:
    from .main import RepeaterPlugin


MAX_CONFIG_TEXT_LENGTH = LLM_API_BASE_MAX_LENGTH
MAX_HISTORY_PAGE = 10_000
MAX_MODEL_CANDIDATES = 500
TEST_INTERRUPT_MESSAGE = "今晚吃什么"
TEST_USER_NAME = "测试群友"
TEST_ADMIN_NAME = "测试群管"
TEST_MUTE_SECONDS = 60
TEST_FEATURE_NAMES: dict[str, str] = {
    "interrupt": "智能打断",
    "mute": "智能禁言提示",
    "proxy_mute": "智能顶替禁言提示",
}
TEST_FAILURE_MESSAGES: dict[str, str] = {
    "timeout": "LLM 调用超时，请检查服务状态或调大超时时间。",
    "invalid_response": "LLM 返回了空回复或无法识别的回复。",
    "request_failed": "LLM 请求失败，请检查供应商、模型和网络。",
}


class ConsoleApi:
    """Page API handlers bound to one loaded plugin instance."""

    def __init__(self, plugin: "RepeaterPlugin") -> None:
        self._plugin = plugin

    async def _chat_provider_catalog(
        self,
    ) -> tuple[list[dict[str, str]], dict[str, Any], bool]:
        """Return configured chat providers without exposing provider secrets."""
        get_all_providers = getattr(
            getattr(self._plugin, "context", None),
            "get_all_providers",
            None,
        )
        if not callable(get_all_providers):
            return [], {}, False
        try:
            providers = get_all_providers()
            if inspect.isawaitable(providers):
                providers = await providers
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning(
                "[repeater] chat provider catalog lookup failed ("
                f"{type(exc).__name__})",
            )
            return [], {}, False
        if not isinstance(providers, (list, tuple)):
            return [], {}, False
        options: list[dict[str, str]] = []
        provider_by_id: dict[str, Any] = {}
        for provider in providers:
            try:
                metadata = provider.meta()
                provider_id = getattr(metadata, "id", "")
                current_model = getattr(metadata, "model", "")
            except Exception:
                continue
            if not isinstance(provider_id, str) or not provider_id.strip():
                continue
            normalized_id = provider_id.strip()
            if normalized_id in provider_by_id:
                continue
            provider_by_id[normalized_id] = provider
            options.append(
                {
                    "id": normalized_id,
                    "label": normalized_id,
                    "current_model": (
                        current_model.strip() if isinstance(current_model, str) else ""
                    ),
                },
            )
        options.sort(key=lambda item: item["id"].casefold())
        return options, provider_by_id, True

    @staticmethod
    def _normalize_page_text(value: object, field_name: str) -> str:
        """Validate one bounded, optional Page configuration value."""
        if not isinstance(value, str):
            raise ValueError(f"{field_name} 必须是字符串")
        normalized = value.strip()
        if len(normalized) > MAX_CONFIG_TEXT_LENGTH:
            raise ValueError(f"{field_name} 不能超过 {MAX_CONFIG_TEXT_LENGTH} 个字符")
        return normalized

    @staticmethod
    def _parse_page_number(value: object, field_name: str) -> int:
        """Parse a positive bounded-page query parameter."""
        if not isinstance(value, str) or not value.isdecimal():
            raise ValueError(f"{field_name} 必须是正整数")
        number = int(value)
        if number < 1:
            raise ValueError(f"{field_name} 必须是正整数")
        return number

    def shutdown_response(self):
        """Reject Page requests after the plugin has begun termination."""
        if not self._plugin.shutting_down:
            return None
        return error_response("插件正在停止，控制台暂不可用。", status_code=503)

    async def _config_payload(self) -> dict[str, Any]:
        """Return saved settings, runtime switches, and provider choices."""
        settings = self._plugin.state_service.settings
        mode = settings.llm_mode
        provider_id = settings.llm_provider_id
        load_provider_catalog = (
            mode == LLM_MODE_ASTRBOT
            or request.query.get("include_provider_catalog") == "1"
        )
        if load_provider_catalog:
            (
                options,
                provider_by_id,
                catalog_available,
            ) = await self._chat_provider_catalog()
        else:
            options, provider_by_id, catalog_available = [], {}, False
        return {
            "mode": mode,
            "provider_id": provider_id,
            "model": settings.llm_model,
            "api_base": settings.llm_api_base,
            "api_key_configured": bool(settings.llm_api_key),
            "timeout_seconds": settings.llm_timeout_seconds,
            "provider_exists": (
                mode == LLM_MODE_OPENAI_COMPATIBLE
                or not provider_id
                or (catalog_available and provider_id in provider_by_id)
            ),
            "provider_catalog_available": catalog_available,
            "providers": options,
            "features": {
                "intelligent_interrupt_enabled": settings.intelligent_interrupt_enabled,
                "intelligent_mute_enabled": settings.intelligent_mute_enabled,
                "mute_enabled": settings.mute_enabled,
            },
            "history": {
                "available": self._plugin._history_available,
                "message": self._plugin._history_storage_error,
            },
        }

    async def get_config(self):
        """Serve saved settings, runtime switches, and provider choices."""
        shutdown_response = self.shutdown_response()
        if shutdown_response is not None:
            return shutdown_response
        return json_response({"status": "ok", "data": await self._config_payload()})

    async def get_models(self):
        """Return model candidates for one explicit configured chat provider."""
        shutdown_response = self.shutdown_response()
        if shutdown_response is not None:
            return shutdown_response
        raw_provider_id = request.query.get("provider_id", "")
        try:
            provider_id = self._normalize_page_text(
                raw_provider_id,
                "provider_id",
            )
        except ValueError as exc:
            return error_response(str(exc))
        if not provider_id:
            return error_response("未选择聊天供应商，无法读取模型列表。")
        _, provider_by_id, catalog_available = await self._chat_provider_catalog()
        if not catalog_available:
            return error_response("聊天供应商列表暂不可用。", status_code=503)
        provider = provider_by_id.get(provider_id)
        if provider is None:
            return error_response("指定的聊天供应商不存在。", status_code=404)
        try:
            models = provider.get_models()
            if inspect.isawaitable(models):
                models = await models
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("[repeater] 读取 LLM 供应商模型列表失败")
            return error_response(
                "无法读取模型列表，仍可手动输入模型 ID。",
                status_code=503,
            )
        if not isinstance(models, (list, tuple, set)):
            return error_response(
                "模型列表格式无效，仍可手动输入模型 ID。",
                status_code=503,
            )
        model_ids = {
            model.strip()
            for model in models
            if isinstance(model, str)
            and model.strip()
            and len(model.strip()) <= MAX_CONFIG_TEXT_LENGTH
        }
        settings = self._plugin.state_service.settings
        saved_model = ""
        if settings.llm_provider_id == provider_id and settings.llm_model:
            saved_model = settings.llm_model
        candidates = sorted(model_ids, key=str.casefold)[:MAX_MODEL_CANDIDATES]
        if saved_model and saved_model not in candidates:
            if len(candidates) == MAX_MODEL_CANDIDATES:
                candidates[-1] = saved_model
            else:
                candidates.append(saved_model)
            candidates.sort(key=str.casefold)
        return json_response(
            {
                "status": "ok",
                "data": {"provider_id": provider_id, "models": candidates},
            },
        )

    async def save_provider_settings(
        self,
        *,
        mode: str,
        provider_id: str,
        model: str,
        api_base: str = "",
        api_key: str | None = None,
    ) -> None:
        """Persist shared provider settings and swap the runtime settings.

        The section is written through ``AstrBotConfig.save_config_async``. A
        failed write restores the previous section; a cancelled request still
        waits for the started write and applies the saved settings first.
        ``api_key=None`` keeps the saved key. Keys of the section that the Page
        does not manage (for example ``timeout_seconds``) are preserved.
        """
        state_service = self._plugin.state_service
        config = self._plugin.config
        async with state_service.save_lock:
            settings = state_service.settings
            previous_section = deepcopy(config.get(CONFIG_SECTION_LLM_PROVIDER))
            section = dict(previous_section or {})
            section.update(
                {
                    "mode": mode,
                    "provider_id": provider_id,
                    "manual_api_base": api_base,
                    "manual_api_key": (
                        settings.llm_api_key if api_key is None else api_key
                    ),
                    "model": model,
                },
            )
            try:
                await persist_config(config, {CONFIG_SECTION_LLM_PROVIDER: section})
            except asyncio.CancelledError:
                state_service.settings = build_settings(config, logger)
                raise
            except Exception:
                if previous_section is None:
                    config.pop(CONFIG_SECTION_LLM_PROVIDER, None)
                else:
                    config[CONFIG_SECTION_LLM_PROVIDER] = previous_section
                raise
            state_service.settings = build_settings(config, logger)

    @classmethod
    def _parse_config_body(
        cls,
        body: dict[str, Any],
    ) -> tuple[str, str, str, str, str | None]:
        """Validate a Page save request; raise ``ValueError`` on bad input."""
        raw_mode = body.get("mode", LLM_MODE_ASTRBOT)
        mode = normalize_llm_mode(raw_mode)
        if not isinstance(raw_mode, str) or raw_mode.strip() != mode:
            raise ValueError("mode 必须是 astrbot 或 openai_compatible。")
        provider_id = cls._normalize_page_text(
            body.get("provider_id", ""),
            "provider_id",
        )
        model = cls._normalize_page_text(body.get("model", ""), "model")
        api_base = normalize_llm_api_base(body.get("api_base", ""))
        if api_base is None:
            raise ValueError(
                f"API Base URL 须为不超过 {LLM_API_BASE_MAX_LENGTH} 个字符的 "
                "http/https 地址，且不能包含账号、密码、查询串或片段。",
            )
        api_key: str | None = None
        if mode == LLM_MODE_OPENAI_COMPATIBLE and "api_key" in body:
            api_key = normalize_llm_api_key(body["api_key"])
            if api_key is None:
                raise ValueError(
                    f"API Key 须为不超过 {LLM_API_KEY_MAX_LENGTH} 个字符的字符串。",
                )
        return mode, provider_id, model, api_base, api_key

    async def save_config(self):
        """Validate and persist the Page's shared provider settings."""
        shutdown_response = self.shutdown_response()
        if shutdown_response is not None:
            return shutdown_response
        body = await request.json(default=None)
        if not isinstance(body, dict):
            return error_response("请求体必须是 JSON 对象。")
        try:
            mode, provider_id, model, api_base, api_key = self._parse_config_body(
                body,
            )
        except ValueError as exc:
            return error_response(str(exc))
        if mode == LLM_MODE_ASTRBOT and provider_id:
            _, provider_by_id, catalog_available = await self._chat_provider_catalog()
            if not catalog_available:
                return error_response("聊天供应商列表暂不可用。", status_code=503)
            if provider_id not in provider_by_id:
                return error_response("所选聊天供应商不存在。", status_code=404)
        try:
            await self.save_provider_settings(
                mode=mode,
                provider_id=provider_id,
                model=model,
                api_base=api_base,
                api_key=api_key,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning(
                f"[repeater] 保存 LLM 供应商配置失败（{type(exc).__name__}）",
            )
            return error_response("保存 LLM 供应商配置失败。", status_code=500)
        return json_response({"status": "ok", "data": await self._config_payload()})

    async def _record_test_generation(
        self,
        *,
        kind: HistoryKind,
        result: IntelligentGenerationResult,
        message_text: str | None,
        prompt: str,
        mute_duration_seconds: int | None,
    ) -> None:
        """Synchronously retain a Page test so an immediate history refresh sees it."""
        await self._plugin._append_history_record(
            self._plugin._history_record_for_generation(
                result,
                kind=kind,
                source="manual_test",
                outcome="success" if result.result_code == "success" else "failed",
                message_text=message_text,
                prompt=prompt,
                mute_duration_seconds=mute_duration_seconds,
            ),
        )

    @staticmethod
    def _test_input(
        kind: HistoryKind,
        settings: RepeaterSettings,
    ) -> tuple[str | None, str, str, int | None]:
        """Return message text, user prompt, system prompt and mute duration."""
        if kind == "interrupt":
            return (
                TEST_INTERRUPT_MESSAGE,
                build_interrupt_prompt(TEST_INTERRUPT_MESSAGE),
                settings.intelligent_interrupt_prompt,
                None,
            )
        if kind == "mute":
            return (
                None,
                build_mute_prompt(TEST_USER_NAME, TEST_MUTE_SECONDS),
                settings.intelligent_mute_prompt,
                TEST_MUTE_SECONDS,
            )
        return (
            None,
            build_proxy_mute_prompt(TEST_USER_NAME, TEST_ADMIN_NAME, TEST_MUTE_SECONDS),
            settings.intelligent_proxy_mute_prompt,
            TEST_MUTE_SECONDS,
        )

    async def _test_failure(
        self,
        *,
        kind: HistoryKind,
        result: IntelligentGenerationResult,
        test_input: tuple[str | None, str, str, int | None],
        message: str,
        status_code: int,
    ):
        """Record a failed test and build the matching error response."""
        message_text, prompt, _, duration = test_input
        await self._record_test_generation(
            kind=kind,
            result=result,
            message_text=message_text,
            prompt=prompt,
            mute_duration_seconds=duration,
        )
        return error_response(
            message,
            status_code=status_code,
            data={"code": result.result_code},
        )

    async def _astrbot_test_blocker(self, provider_id: str) -> tuple[str, int] | None:
        """Return why an AstrBot-mode test cannot run, or ``None`` when it can.

        Tests have no triggering session, so a blank provider cannot be resolved.
        """
        if not provider_id:
            return (
                "未指定聊天供应商时会跟随触发会话；测试前请先选择并保存一个聊天供应商。",
                409,
            )
        _, provider_by_id, catalog_available = await self._chat_provider_catalog()
        if not catalog_available:
            return "聊天供应商列表暂不可用。", 503
        if provider_id not in provider_by_id:
            return "已保存的聊天供应商不存在，请重新选择并保存。", 409
        return None

    async def _run_test(self, kind: HistoryKind):
        """Run one fixed generation test without group side effects."""
        shutdown_response = self.shutdown_response()
        if shutdown_response is not None:
            return shutdown_response
        settings = self._plugin.state_service.settings
        test_input = self._test_input(kind, settings)
        message_text, prompt, system_prompt, duration = test_input
        if settings.llm_mode == LLM_MODE_ASTRBOT:
            blocked = await self._astrbot_test_blocker(settings.llm_provider_id)
            if blocked is not None:
                message, status_code = blocked
                return await self._test_failure(
                    kind=kind,
                    result=IntelligentGenerationResult(
                        completion=None,
                        provider_id=settings.llm_provider_id or None,
                        model=settings.llm_model,
                        latency_ms=0,
                        result_code="provider_resolution_failed",
                    ),
                    test_input=test_input,
                    message=message,
                    status_code=status_code,
                )
        result = await self._plugin.llm_client.generate(
            prompt=prompt,
            system_prompt=system_prompt,
            settings=settings,
            unified_msg_origin=None,
            feature_name=f"{TEST_FEATURE_NAMES[kind]}测试",
        )
        if result.result_code == "provider_resolution_failed":
            return await self._test_failure(
                kind=kind,
                result=result,
                test_input=test_input,
                message="OpenAI 兼容直连需要先保存 API Base URL、API Key 和模型 ID。",
                status_code=409,
            )
        if result.result_code != "success":
            return await self._test_failure(
                kind=kind,
                result=result,
                test_input=test_input,
                message=TEST_FAILURE_MESSAGES.get(
                    result.result_code,
                    "LLM 调用失败，请检查供应商和模型配置。",
                ),
                status_code=504 if result.result_code == "timeout" else 502,
            )
        await self._record_test_generation(
            kind=kind,
            result=result,
            message_text=message_text,
            prompt=prompt,
            mute_duration_seconds=duration,
        )
        return json_response(
            {
                "status": "ok",
                "data": {
                    "text": result.completion,
                    "prompt": prompt,
                    "provider_id": result.provider_id,
                    "model": result.model,
                    "latency_ms": result.latency_ms,
                },
            },
        )

    def test_handler(self, kind: HistoryKind):
        """Return the Page handler that tests one generation kind."""
        if kind not in TEST_FEATURE_NAMES:
            raise ValueError(f"unknown test kind: {kind}")

        async def handler():
            return await self._run_test(kind)

        return handler

    async def get_history(self):
        """Serve bounded, time-windowed call records."""
        shutdown_response = self.shutdown_response()
        if shutdown_response is not None:
            return shutdown_response
        if not self._plugin._history_available:
            return error_response(
                self._plugin._history_storage_error or "调用记录存储不可用。",
                status_code=503,
            )
        raw_window = request.query.get("window", "24h")

        raw_kind = request.query.get("kind", "all")
        try:
            if raw_window not in {"day", "24h", "2d", "3d", "7d"}:
                raise ValueError("window 必须是 day、24h、2d、3d 或 7d。")
            if raw_kind != "all" and raw_kind not in TEST_FEATURE_NAMES:
                raise ValueError("kind 必须是 all、interrupt、mute 或 proxy_mute。")
            page = self._parse_page_number(request.query.get("page", "1"), "page")
            if page > MAX_HISTORY_PAGE:
                raise ValueError(f"page 不能超过 {MAX_HISTORY_PAGE}。")
            page_size = self._parse_page_number(
                request.query.get("page_size", "50"),
                "page_size",
            )
            if page_size > 100:
                raise ValueError("page_size 不能超过 100。")
        except ValueError as exc:
            return error_response(str(exc))
        try:
            history_page = await self._plugin.history_store.query(
                window=raw_window,
                kind=None if raw_kind == "all" else raw_kind,
                page=page,
                page_size=page_size,
            )
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("[repeater] 读取调用记录失败")
            return error_response("调用记录存储不可用。", status_code=503)
        return json_response({"status": "ok", "data": history_page.to_dict()})

    async def clear_history(self):
        """Delete all persisted LLM call records."""
        shutdown_response = self.shutdown_response()
        if shutdown_response is not None:
            return shutdown_response
        await asyncio.shield(self._plugin._drain_history_write_tasks())
        if not self._plugin._history_available:
            await self._plugin._initialize_history_store()
        if not self._plugin._history_available:
            return error_response(
                self._plugin._history_storage_error or "调用记录存储不可用。",
                status_code=503,
            )
        try:
            deleted = await self._plugin.history_store.clear()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("[repeater] 清理调用记录失败")
            return error_response("调用记录存储不可用。", status_code=503)
        return json_response({"status": "ok", "data": {"deleted": deleted}})
