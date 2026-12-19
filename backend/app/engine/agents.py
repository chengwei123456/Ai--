"""按节点配置 Provider、模型和提示词的通用 JSON Agent 适配器。"""

import json
from typing import Any

import httpx

from app.provider_service import (
    ProviderServiceError,
    load_provider_credentials,
    validate_provider_destination,
)


class AgentExecutionError(RuntimeError):
    """Provider 调用失败或模型返回内容不符合统一 JSON 输出约定。"""


def _parse_model_response(
    response: httpx.Response,
) -> tuple[dict[str, Any], dict[str, Any], str]:
    try:
        body = response.json()
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise AgentExecutionError("模型服务返回的响应不是合法 JSON，请检查服务地址或服务商响应。") from exc

    if not isinstance(body, dict):
        raise AgentExecutionError("模型服务响应格式无效，预期 JSON 对象。")
    try:
        content = body["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as exc:
        raise AgentExecutionError("模型服务响应缺少 choices[0].message.content。") from exc
    if not isinstance(content, str) or not content.strip():
        raise AgentExecutionError("模型服务没有返回文本内容，请检查所选模型是否可用。")

    value = content.strip()
    lines = value.splitlines()
    if (
        len(lines) >= 3
        and lines[0].strip().lower() in {"```", "```json"}
        and lines[-1].strip() == "```"
    ):
        value = "\n".join(lines[1:-1]).strip()
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        parsed = _find_json_object(value)
        if parsed is not None:
            return body, parsed, "json_extracted"
        return body, {"text": value}, "text"
    if isinstance(parsed, dict):
        return body, parsed, "json"
    if isinstance(parsed, list):
        return body, {"items": parsed}, "json_array"
    return body, {"value": parsed}, "json_value"


def _find_json_object(value: str) -> dict[str, Any] | None:
    decoder = json.JSONDecoder()
    for index, character in enumerate(value):
        if character != "{":
            continue
        try:
            parsed, _ = decoder.raw_decode(value, index)
        except json.JSONDecodeError:
            continue
        if isinstance(parsed, dict):
            return parsed
    return None


class AgentProvider:
    """根据节点配置选择模拟模型或 OpenAI 兼容接口。"""

    async def run(
        self,
        *,
        inputs: dict[str, Any],
        config: dict[str, Any],
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        provider = str(config.get("provider") or "mock").strip().lower()
        if provider == "mock":
            return self._mock(inputs, config), {"provider": "mock", "model": "mock"}
        if provider == "openai_compatible":
            return await self._openai(inputs, config)
        raise AgentExecutionError(f"不支持的模型 Provider：{provider}")

    def _mock(self, inputs: dict[str, Any], config: dict[str, Any]) -> dict[str, Any]:
        """模拟输出不绑定业务角色，任意 Agent 节点都可用它验证数据流。"""
        configured_output = config.get("mock_output")
        if isinstance(configured_output, dict):
            return configured_output
        return {
            "message": "模拟 Agent 已处理输入。配置 OpenAI 兼容 Provider 后可调用真实模型。",
            "received": inputs,
        }

    async def _openai(
        self,
        inputs: dict[str, Any],
        config: dict[str, Any],
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        provider_id = str(config.get("model_provider_id") or "").strip()
        model = str(config.get("model_id") or "").strip()
        if not provider_id or not model:
            raise AgentExecutionError("请选择已保存的模型服务和模型")
        try:
            provider = await load_provider_credentials(provider_id)
        except ProviderServiceError as exc:
            raise AgentExecutionError(str(exc)) from exc
        base_url = str(provider["base_url"]).rstrip("/")
        api_key = str(provider["api_key"])
        try:
            await validate_provider_destination(base_url)
        except ProviderServiceError as exc:
            raise AgentExecutionError(str(exc)) from exc
        configured_models = provider["models"]
        if isinstance(configured_models, list) and model not in configured_models:
            raise AgentExecutionError("所选模型不在该模型服务的列表中，请刷新模型后重新选择")

        prompt = str(config.get("prompt") or "Complete the task from the provided input and return a JSON object.")
        temperature = config.get("temperature", 0.2)
        if isinstance(temperature, bool) or not isinstance(temperature, (int, float)):
            temperature = 0.2
        temperature = max(0.0, min(2.0, float(temperature)))
        payload = {
            "model": model,
            "temperature": temperature,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": f"{prompt}\n请只返回有效的 JSON 对象，不要使用 Markdown。"},
                {"role": "user", "content": json.dumps(inputs, ensure_ascii=False)},
            ],
        }
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(90, connect=10), follow_redirects=False
            ) as client:
                response = await client.post(
                    f"{base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    json=payload,
                )
                response.raise_for_status()
            body, parsed, output_format = _parse_model_response(response)
            metadata = {
                "provider": str(provider["name"]),
                "provider_id": provider_id,
                "model": model,
                "output_format": output_format,
            }
            usage = body.get("usage")
            if isinstance(usage, dict):
                metadata["usage"] = usage
            return parsed, metadata
        except AgentExecutionError:
            raise
        except httpx.HTTPStatusError as exc:
            raise AgentExecutionError(
                f"模型服务返回 HTTP {exc.response.status_code}"
            ) from exc
        except (httpx.HTTPError, KeyError, IndexError, TypeError, json.JSONDecodeError) as exc:
            # 不回显请求头或原始服务响应，避免错误信息包含密钥等敏感内容。
            raise AgentExecutionError(f"模型请求或 JSON 解析失败：{type(exc).__name__}") from exc
