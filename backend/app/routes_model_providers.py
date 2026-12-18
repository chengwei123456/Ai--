"""Provider 配置接口；响应只提供密钥状态，不提供密钥明文或密文。"""

import json
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from sqlalchemy import select

from app.database import SessionFactory
from app.models import ModelProviderRecord, utc_now
from app.provider_service import ProviderServiceError, clean_model_ids, fetch_model_ids
from app.schemas import (
    ModelProviderCreateRequest,
    ModelProviderDiscoverRequest,
    ModelProviderUpdateRequest,
    ModelProviderUrlRequest,
)
from app.security import encrypt_secret

router = APIRouter(prefix="/api/model-providers", tags=["model-providers"])


@router.get("")
async def list_model_providers():
    """返回可用于节点选择的 Provider 信息，API Key 始终只返回是否已设置和末四位。"""
    async with SessionFactory() as session:
        providers = (
            await session.scalars(select(ModelProviderRecord).order_by(ModelProviderRecord.created_at))
        ).all()
    return {"items": [_public_provider(provider) for provider in providers]}


@router.post("/discover")
async def discover_models(body: ModelProviderDiscoverRequest):
    """用本次提交的凭证试连并读取模型列表，不会保存或回显密钥。"""
    try:
        models = await fetch_model_ids(body.base_url, body.api_key.get_secret_value())
    except ProviderServiceError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"models": models}


@router.post("", status_code=201)
async def create_model_provider(body: ModelProviderCreateRequest):
    _validate_models(body.models)
    provider = ModelProviderRecord(
        id=str(uuid4()),
        name=body.name.strip(),
        base_url=body.base_url,
        api_key_encrypted=encrypt_secret(body.api_key.get_secret_value()),
        api_key_hint=_key_hint(body.api_key.get_secret_value()),
        models_json=json.dumps(clean_model_ids(body.models), ensure_ascii=False),
    )
    async with SessionFactory() as session:
        session.add(provider)
        await session.commit()
        await session.refresh(provider)
    return _public_provider(provider)


@router.put("/{provider_id}")
async def update_model_provider(provider_id: str, body: ModelProviderUpdateRequest):
    if body.models is not None:
        _validate_models(body.models)
    async with SessionFactory() as session:
        provider = await session.get(ModelProviderRecord, provider_id)
        if provider is None:
            raise HTTPException(status_code=404, detail="模型服务不存在")
        provider.name = body.name.strip()
        provider.base_url = body.base_url
        if body.api_key is not None:
            api_key = body.api_key.get_secret_value()
            provider.api_key_encrypted = encrypt_secret(api_key)
            provider.api_key_hint = _key_hint(api_key)
        if body.models is not None:
            provider.models_json = json.dumps(clean_model_ids(body.models), ensure_ascii=False)
        provider.updated_at = utc_now()
        await session.commit()
        await session.refresh(provider)
    return _public_provider(provider)


@router.post("/{provider_id}/refresh")
async def refresh_model_provider(provider_id: str):
    """使用已保存的凭证刷新模型；失败时保留原列表，不泄露服务端响应正文。"""
    async with SessionFactory() as session:
        provider = await session.get(ModelProviderRecord, provider_id)
        if provider is None:
            raise HTTPException(status_code=404, detail="模型服务不存在")
        from app.security import decrypt_secret

        try:
            api_key = decrypt_secret(provider.api_key_encrypted)
        except RuntimeError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        base_url = provider.base_url
    try:
        models = await fetch_model_ids(base_url, api_key)
    except ProviderServiceError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    async with SessionFactory() as session:
        provider = await session.get(ModelProviderRecord, provider_id)
        if provider is None:
            raise HTTPException(status_code=404, detail="模型服务已被删除")
        provider.models_json = json.dumps(models, ensure_ascii=False)
        provider.updated_at = utc_now()
        await session.commit()
        await session.refresh(provider)
    return _public_provider(provider)


@router.post("/{provider_id}/discover")
async def discover_saved_provider_models(provider_id: str, body: ModelProviderUrlRequest):
    """用已保存的密钥探测编辑中的地址，但不提前修改已保存配置。"""
    async with SessionFactory() as session:
        provider = await session.get(ModelProviderRecord, provider_id)
        if provider is None:
            raise HTTPException(status_code=404, detail="模型服务不存在")
        from app.security import decrypt_secret

        try:
            api_key = decrypt_secret(provider.api_key_encrypted)
        except RuntimeError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc
    try:
        models = await fetch_model_ids(body.base_url, api_key)
    except ProviderServiceError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"models": models}


@router.delete("/{provider_id}", status_code=204)
async def delete_model_provider(provider_id: str):
    async with SessionFactory() as session:
        provider = await session.get(ModelProviderRecord, provider_id)
        if provider is None:
            raise HTTPException(status_code=404, detail="模型服务不存在")
        await session.delete(provider)
        await session.commit()


def _validate_models(models: list[str]) -> None:
    if any(not isinstance(model, str) or not model.strip() or len(model) > 200 for model in models):
        raise HTTPException(status_code=422, detail="模型名称必须是 1 到 200 个字符")


def _key_hint(api_key: str) -> str:
    """仅对长度超过四位的密钥显示末四位，避免短测试密钥被完整回显。"""
    return api_key[-4:] if len(api_key) > 4 else ""


def _public_provider(provider: ModelProviderRecord) -> dict:
    """集中定义脱敏响应，防止后续接口误将 ORM 密文直接序列化。"""
    try:
        models = json.loads(provider.models_json)
    except (TypeError, ValueError):
        models = []
    return {
        "id": provider.id,
        "name": provider.name,
        "base_url": provider.base_url,
        "api_format": "openai_compatible",
        "models": clean_model_ids(models) if isinstance(models, list) else [],
        "has_api_key": bool(provider.api_key_encrypted),
        "api_key_hint": provider.api_key_hint,
        "created_at": provider.created_at,
        "updated_at": provider.updated_at,
    }
