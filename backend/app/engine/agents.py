"""角色输出适配器：默认确定性模拟，也可选服务端 OpenAI 兼容接口。"""

import json
import os
from typing import Any

import httpx
from pydantic import BaseModel, ValidationError

from app.schemas import ImplementationProposal, RequirementSpec


class AgentExecutionError(RuntimeError):
    """模型不可用或结构化输出不符合约定；这不是浏览器业务测试失败。"""


class AgentProvider:
    def __init__(self) -> None:
        self.mode = os.getenv("AGENTCANVAS_AGENT_MODE", "mock").strip().lower()

    async def run(
        self,
        *,
        role: str,
        requirement: str,
        approved_spec: dict[str, Any] | None,
        feedback: list[dict[str, Any]],
        config: dict[str, Any],
    ) -> tuple[dict[str, Any], str]:
        if self.mode == "mock":
            return self._mock(role, requirement, approved_spec, feedback, config), "mock"
        if self.mode != "openai":
            raise AgentExecutionError("AGENTCANVAS_AGENT_MODE 仅支持 mock 或 openai")
        return await self._openai(role, requirement, approved_spec, feedback, config)

    def _mock(
        self,
        role: str,
        requirement: str,
        approved_spec: dict[str, Any] | None,
        feedback: list[dict[str, Any]],
        config: dict[str, Any],
    ) -> dict[str, Any]:
        if role == "product":
            return RequirementSpec(
                summary=requirement[:500],
                acceptance_criteria=[
                    "提示在最后一次点击后自动关闭",
                    "淡出期间再次点击时重新开始关闭计时",
                    "同时只显示一条提示",
                ],
            ).model_dump()
        if role == "developer":
            prior_proposal = config.get("mock_initial_restart_on_click", False)
            return ImplementationProposal(
                duration_ms=_bounded_int(config.get("duration_ms", 3000), 300, 15000, 3000),
                restart_on_click=bool(prior_proposal or feedback),
                max_visible=1,
                reason=(
                    "根据上一轮浏览器失败证据，在每次点击时重置计时器。"
                    if feedback
                    else "本轮使用基础提示配置，等待浏览器验收。"
                ),
            ).model_dump()
        if role == "tester":
            return {"selected_supplementary_tests": [], "reason": "固定必测集由程序执行。"}
        raise AgentExecutionError(f"不支持的 Agent 角色：{role}")

    async def _openai(
        self,
        role: str,
        requirement: str,
        approved_spec: dict[str, Any] | None,
        feedback: list[dict[str, Any]],
        config: dict[str, Any],
    ) -> tuple[dict[str, Any], str]:
        base_url = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        api_key = os.getenv("OPENAI_API_KEY", "")
        model = str(config.get("model_id") or os.getenv("OPENAI_MODEL", ""))
        if not api_key or not model:
            raise AgentExecutionError("真实模型模式需要设置 OPENAI_API_KEY 与 OPENAI_MODEL")

        schema: type[BaseModel]
        if role == "product":
            schema = RequirementSpec
        elif role == "developer":
            schema = ImplementationProposal
        else:
            raise AgentExecutionError(f"真实模型暂不支持角色：{role}")

        system_prompt = str(config.get("prompt") or "你是谨慎的研发 Agent，只返回符合 JSON Schema 的结构化结果。")
        if role == "developer":
            system_prompt += (
                " 只输出组件配置，不得输出或执行代码；仅可修改 duration_ms、restart_on_click、"
                "max_visible 和 reason。"
            )
        user_payload = {
            "requirement": requirement,
            "approved_spec": approved_spec,
            "previous_test_feedback": feedback,
        }
        payload = {
            "model": model,
            "temperature": 0.2,
            "response_format": {
                "type": "json_schema",
                "json_schema": {
                    "name": schema.__name__,
                    "strict": True,
                    "schema": schema.model_json_schema(),
                },
            },
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": json.dumps(user_payload, ensure_ascii=False)},
            ],
        }
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(45, connect=10)) as client:
                response = await client.post(
                    f"{base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    json=payload,
                )
                response.raise_for_status()
            body = response.json()
            content = body["choices"][0]["message"]["content"]
            parsed = json.loads(content)
            validated = schema.model_validate(parsed)
            return validated.model_dump(), model
        except (httpx.HTTPError, KeyError, IndexError, TypeError, json.JSONDecodeError, ValidationError) as exc:
            # 只把安全的错误类别写入运行状态，避免把带令牌的请求头回显给用户。
            raise AgentExecutionError(f"真实模型请求或结构化输出校验失败：{type(exc).__name__}") from exc


def _bounded_int(value: Any, minimum: int, maximum: int, fallback: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return fallback
    return max(minimum, min(maximum, value))

