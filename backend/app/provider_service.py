"""模型 Provider 的 API 发现、持久化凭证读取与模型列表校验。"""

import asyncio
import ipaddress
import json
import socket
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.database import SessionFactory
from app.models import ModelProviderRecord
from app.security import decrypt_secret


class ProviderServiceError(RuntimeError):
    """不包含请求头、API Key 或第三方原始响应的安全错误。"""


MAX_MODEL_LIST_BYTES = 2 * 1024 * 1024


async def validate_provider_destination(base_url: str) -> None:
    """拒绝 localhost、内网和其他非公网 IP，降低自定义 URL 的 SSRF 风险。"""
    parsed = urlsplit(base_url)
    hostname = parsed.hostname
    if not hostname:
        raise ProviderServiceError("模型服务地址无效")
    if hostname.lower().rstrip(".") == "localhost" or hostname.lower().endswith((".localhost", ".local")):
        raise ProviderServiceError("模型服务地址不能指向本机或本地域名")

    try:
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        try:
            addresses = {ipaddress.ip_address(hostname)}
        except ValueError:
            records = await asyncio.wait_for(
                asyncio.to_thread(socket.getaddrinfo, hostname, port, 0, socket.SOCK_STREAM),
                timeout=5,
            )
            addresses = {ipaddress.ip_address(record[4][0]) for record in records}
    except (OSError, ValueError, TimeoutError) as exc:
        raise ProviderServiceError("模型服务域名无法解析") from exc

    if not addresses or any(not address.is_global for address in addresses):
        raise ProviderServiceError("模型服务地址必须解析到公网 IP")


def clean_model_ids(values: list[Any]) -> list[str]:
    """只保留短模型 ID 并去重，避免把 Provider 返回的大对象写入本地库。"""
    result: list[str] = []
    for item in values:
        if not isinstance(item, str):
            continue
        model_id = item.strip()
        if model_id and len(model_id) <= 200 and model_id not in result:
            result.append(model_id)
        if len(result) == 500:
            break
    return result


async def fetch_model_ids(base_url: str, api_key: str) -> list[str]:
    """从 OpenAI 兼容的 /models 端点发现模型，不跟随重定向以免转发凭证。"""
    await validate_provider_destination(base_url)
    try:
        async with (
            httpx.AsyncClient(timeout=httpx.Timeout(20, connect=8)) as client,
            client.stream(
                "GET",
                f"{base_url.rstrip('/')}/models",
                headers={"Authorization": f"Bearer {api_key}"},
                follow_redirects=False,
            ) as response,
        ):
            response.raise_for_status()
            content_length = response.headers.get("content-length")
            if content_length and int(content_length) > MAX_MODEL_LIST_BYTES:
                raise ProviderServiceError("模型列表响应超过 2 MiB 限制")
            body = bytearray()
            async for chunk in response.aiter_bytes():
                body.extend(chunk)
                if len(body) > MAX_MODEL_LIST_BYTES:
                    raise ProviderServiceError("模型列表响应超过 2 MiB 限制")
        payload = json.loads(body)
        if not isinstance(payload, dict):
            raise ProviderServiceError("模型服务返回的数据格式无效")
        entries = payload.get("data", payload.get("models", []))
        if not isinstance(entries, list):
            raise ProviderServiceError("模型服务返回的数据格式无效")
        return clean_model_ids([item.get("id") for item in entries if isinstance(item, dict)])
    except ProviderServiceError:
        raise
    except httpx.HTTPStatusError as exc:
        raise ProviderServiceError(f"模型服务返回 HTTP {exc.response.status_code}") from exc
    except httpx.HTTPError as exc:
        raise ProviderServiceError(f"连接模型服务失败：{type(exc).__name__}") from exc
    except (ValueError, TypeError) as exc:
        raise ProviderServiceError("模型服务返回的 JSON 无法解析") from exc


async def load_provider_credentials(provider_id: str) -> dict[str, str | list[str]]:
    """运行 Agent 时按 ID 读取配置，并在服务端解密密钥。"""
    async with SessionFactory() as session:
        provider = await session.get(ModelProviderRecord, provider_id)
        if provider is None:
            raise ProviderServiceError("所选模型服务不存在，请重新选择")
        try:
            api_key = decrypt_secret(provider.api_key_encrypted)
        except RuntimeError as exc:
            raise ProviderServiceError(str(exc)) from exc
        models = json.loads(provider.models_json)
        return {
            "id": provider.id,
            "name": provider.name,
            "base_url": provider.base_url,
            "api_key": api_key,
            "models": models if isinstance(models, list) else [],
        }
