import os
from cryptography.fernet import Fernet, InvalidToken


class TokenEncryptionConfigError(RuntimeError):
    """Raised when TOKEN_ENCRYPTION_KEY is missing or invalid."""


class TokenEncryptionService:
    """Encrypts and decrypts OAuth refresh/access tokens using Fernet (AES-128-CBC + HMAC-SHA256)."""

    def __init__(self, key: str | None = None) -> None:
        raw_key = (key if key is not None else os.getenv("TOKEN_ENCRYPTION_KEY", "")).strip()
        if not raw_key:
            raise TokenEncryptionConfigError(
                "TOKEN_ENCRYPTION_KEY is not configured. Generate one with: "
                "python3 -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'"
            )
        try:
            self._fernet = Fernet(raw_key.encode("utf-8"))
        except Exception as exc:
            raise TokenEncryptionConfigError(
                "TOKEN_ENCRYPTION_KEY must be a valid 32-byte URL-safe base64 Fernet key."
            ) from exc

    def encrypt(self, plaintext: str) -> str:
        if not plaintext:
            raise ValueError("Cannot encrypt empty token value.")
        return self._fernet.encrypt(plaintext.encode("utf-8")).decode("utf-8")

    def decrypt(self, ciphertext: str) -> str:
        try:
            return self._fernet.decrypt(ciphertext.encode("utf-8")).decode("utf-8")
        except InvalidToken as exc:
            raise ValueError("Stored OAuth token could not be decrypted with the current key.") from exc
