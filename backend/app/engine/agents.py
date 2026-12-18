"""按节点配置 Provider、模型和提示词的通用 JSON Agent 适配器。"""

import json
import os
from typing import Any

import httpx


class AgentExecutionError(RuntimeError):
    """Provider 调用失败或模型返回内容不符合统一 JSON 输出约定。"""


class AgentProvider:
    """根据节点配置选择模拟模型或 OpenAI 兼容接口。"""

    def __init__(self) -> None:
        self.default_provider = os.getenv("AGENTCANVAS_AGENT_MODE", "mock").strip().lower()

    async def run(
        self,
        *,
        inputs: dict[str, Any],
        config: dict[str, Any],
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        provider = str(config.get("provider") or "default").strip().lower()
        if provider == "default":
            provider = self.default_provider
        if provider == "mock":
            return self._mock(inputs, config), {"provider": "mock", "model": "mock"}
        if provider in {"openai", "openai_compatible"}:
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
        base_url = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        api_key = os.getenv("OPENAI_API_KEY", "")
        model = str(config.get("model_id") or os.getenv("OPENAI_MODEL", "")).strip()
        if not api_key or not model:
            raise AgentExecutionError(
                "OpenAI 兼容模式需要设置服务端 OPENAI_API_KEY 与 OPENAI_MODEL，或在节点填写模型名称"
            )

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
            async with httpx.AsyncClient(timeout=httpx.Timeout(90, connect=10)) as client:
                response = await client.post(
                    f"{base_url}/chat/completions",
                    headers={"Authorization": f"Bearer {api_key}"},
                    json=payload,
                )
                response.raise_for_status()
            body = response.json()
            content = body["choices"][0]["message"]["content"]
            parsed = json.loads(content)
            if not isinstance(parsed, dict):
                raise AgentExecutionError("模型必须返回 JSON 对象")
            metadata = {"provider": "openai_compatible", "model": model}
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
