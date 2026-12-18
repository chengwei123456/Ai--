"""对本地保存的 Provider 凭证做认证加密，避免数据库中出现明文密钥。"""

import os

from cryptography.fernet import Fernet, InvalidToken

from app.database import DATA_DIR

KEY_FILE = DATA_DIR / ".credentials.key"


def _fernet() -> Fernet:
    """优先使用部署环境注入的密钥；本地开发时在 data 目录生成持久密钥。"""
    configured_key = os.getenv("AGENTCANVAS_CREDENTIALS_KEY", "").strip()
    if configured_key:
        try:
            return Fernet(configured_key.encode("ascii"))
        except (ValueError, UnicodeEncodeError) as exc:
            raise RuntimeError("AGENTCANVAS_CREDENTIALS_KEY 不是有效的 Fernet 密钥") from exc

    KEY_FILE.parent.mkdir(parents=True, exist_ok=True)
    try:
        descriptor = os.open(KEY_FILE, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        key = KEY_FILE.read_bytes()
    else:
        key = Fernet.generate_key()
        with os.fdopen(descriptor, "wb") as key_file:
            key_file.write(key)
    try:
        return Fernet(key)
    except ValueError as exc:
        raise RuntimeError("本地凭证加密密钥无效，请检查 data/.credentials.key") from exc


def encrypt_secret(value: str) -> str:
    """加密 API Key 后返回可存入数据库的 ASCII 字符串。"""
    return _fernet().encrypt(value.encode("utf-8")).decode("ascii")


def decrypt_secret(value: str) -> str:
    """解密 Provider API Key；密钥轮换或密文损坏时给出不含密文的错误。"""
    try:
        return _fernet().decrypt(value.encode("ascii")).decode("utf-8")
    except (InvalidToken, UnicodeEncodeError, UnicodeDecodeError) as exc:
        raise RuntimeError("模型服务凭证无法解密，请检查凭证加密密钥配置") from exc
