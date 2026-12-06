"""插件秘密值的本机加密存储。

当前唯一支持的密钥库是 Windows DPAPI。文件里只保存密文和公开尾号，普通
``settings.json``、日志与管理页响应都不会接触明文密钥。
"""

from __future__ import annotations

import base64
import binascii
import json
import os
from pathlib import Path
from typing import Protocol

SECRET_SCHEMA_VERSION = 1
DPAPI_ALGORITHM = "windows-dpapi"


class SecretRepositoryError(RuntimeError):
    """密钥库不可用；错误文本不包含秘密值。"""


class DpapiUnavailableError(SecretRepositoryError):
    """当前平台不能使用 Windows DPAPI。"""


class SecretBindingError(SecretRepositoryError):
    """密钥绑定的端点与当前配置不一致。"""


class Cipher(Protocol):
    def protect(self, plaintext: bytes) -> bytes: ...

    def unprotect(self, ciphertext: bytes) -> bytes: ...


class WindowsDpapiCipher:
    """Windows CryptProtectData / CryptUnprotectData 的窄封装。"""

    def protect(self, plaintext: bytes) -> bytes:
        return self._transform(plaintext, protect=True)

    def unprotect(self, ciphertext: bytes) -> bytes:
        return self._transform(ciphertext, protect=False)

    @staticmethod
    def _transform(data: bytes, *, protect: bool) -> bytes:
        if os.name != "nt":
            raise DpapiUnavailableError(
                "云 API Key 的加密保存仅支持 Windows；不会以明文写入密钥库"
            )

        try:
            import ctypes

            class DATA_BLOB(ctypes.Structure):
                _fields_ = [
                    ("cbData", ctypes.c_ulong),
                    ("pbData", ctypes.POINTER(ctypes.c_ubyte)),
                ]

            crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.LocalFree.argtypes = [ctypes.c_void_p]
            kernel32.LocalFree.restype = ctypes.c_void_p

            source = ctypes.create_string_buffer(data, len(data))
            input_blob = DATA_BLOB()
            input_blob.pbData = ctypes.cast(source, ctypes.POINTER(ctypes.c_ubyte))
            input_blob.cbData = len(data)
            output_blob = DATA_BLOB()

            if protect:
                function = crypt32.CryptProtectData
                flags = 0x01  # CRYPTPROTECT_UI_FORBIDDEN
            else:
                function = crypt32.CryptUnprotectData
                flags = 0

            function.argtypes = [
                ctypes.POINTER(DATA_BLOB),
                ctypes.c_wchar_p,
                ctypes.POINTER(DATA_BLOB),
                ctypes.c_void_p,
                ctypes.c_void_p,
                ctypes.c_ulong,
                ctypes.POINTER(DATA_BLOB),
            ]
            function.restype = ctypes.c_bool
            succeeded = function(
                ctypes.byref(input_blob),
                None,
                None,
                None,
                None,
                flags,
                ctypes.byref(output_blob),
            )
            if not succeeded:
                action = "加密" if protect else "解密"
                raise SecretRepositoryError(f"Windows DPAPI {action}失败")

            try:
                return ctypes.string_at(output_blob.pbData, output_blob.cbData)
            finally:
                if output_blob.pbData:
                    kernel32.LocalFree(output_blob.pbData)
        except SecretRepositoryError:
            raise
        except Exception as error:  # noqa: BLE001 - 不把底层异常文本暴露给上层
            action = "加密" if protect else "解密"
            raise SecretRepositoryError(
                f"Windows DPAPI {action}失败（{type(error).__name__}）"
            ) from None


def key_tail(secret: str) -> str:
    """只返回长密钥的末 4 位；短密钥不暴露完整值。"""
    value = str(secret or "")
    return value[-4:] if len(value) > 4 else ""


class DpapiSecretRepository:
    """版本化的 DPAPI 密文文件。"""

    def __init__(self, path: Path, *, cipher: Cipher | None = None) -> None:
        self.path = Path(path)
        self.cipher = cipher or WindowsDpapiCipher()

    def _read_payload(self) -> dict | None:
        if not self.path.is_file():
            return None
        try:
            value = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise SecretRepositoryError("密钥库损坏或无法读取") from error
        if not isinstance(value, dict):
            raise SecretRepositoryError("密钥库格式不受支持")
        if value.get("schemaVersion") != SECRET_SCHEMA_VERSION:
            raise SecretRepositoryError("密钥库版本不受支持")
        if value.get("algorithm") != DPAPI_ALGORITHM:
            raise SecretRepositoryError("密钥库加密算法不受支持")
        ciphertext = value.get("ciphertext")
        if not isinstance(ciphertext, str):
            raise SecretRepositoryError("密钥库缺少密文")
        return value

    def has_key(self) -> bool:
        payload = self._read_payload()
        return bool(payload and payload.get("ciphertext"))

    def public_state(self) -> dict[str, object]:
        payload = self._read_payload()
        if not payload or not payload.get("ciphertext"):
            return {
                "hasKey": False,
                "keyTail": "",
                "keyProvider": "",
                "keyEndpoint": "",
            }
        return {
            "hasKey": True,
            "keyTail": str(payload.get("keyTail") or "")[:4],
            "keyProvider": str(payload.get("provider") or ""),
            "keyEndpoint": str(payload.get("endpoint") or ""),
        }

    def _decrypt_payload(self, payload: dict | None) -> str:
        if not payload or not payload.get("ciphertext"):
            return ""
        try:
            encrypted = base64.b64decode(
                str(payload.get("ciphertext") or ""), validate=True
            )
        except (binascii.Error, ValueError) as error:
            raise SecretRepositoryError("密钥库密文损坏") from error
        try:
            plaintext = self.cipher.unprotect(encrypted)
            return plaintext.decode("utf-8")
        except DpapiUnavailableError:
            raise
        except SecretRepositoryError:
            raise SecretRepositoryError(
                "密钥库无法解密；可能已复制到另一 Windows 用户，请重新配置"
            ) from None
        except Exception as error:  # noqa: BLE001 - 不暴露解密细节或秘密值
            raise SecretRepositoryError(
                f"密钥库无法解密（{type(error).__name__}）；可能已复制到另一 Windows 用户"
            ) from None

    def read(self) -> str:
        return self._decrypt_payload(self._read_payload())

    def read_for_endpoint(self, endpoint: str) -> str:
        """只在密钥绑定端点与当前端点完全一致时返回明文。"""
        payload = self._read_payload()
        if not payload or not payload.get("ciphertext"):
            return ""
        bound_endpoint = str(payload.get("endpoint") or "").strip()
        if not bound_endpoint or bound_endpoint != str(endpoint or "").strip():
            raise SecretBindingError(
                "已保存的 API Key 未绑定端点或绑定其他端点，不会发送到当前端点；请重新填写 API Key"
            )
        # 必须解密本次读取的同一份快照，不能再次 read()，否则并发换 Key 时可能
        # 校验旧绑定却返回新 Key。
        return self._decrypt_payload(payload)

    def save(
        self, secret: str, *, provider: str = "", endpoint: str = ""
    ) -> dict[str, object]:
        if not isinstance(secret, str) or not secret.strip():
            raise ValueError("API Key 不能为空")
        value = secret.strip()
        if len(value) > 4096:
            raise ValueError("API Key 太长")
        try:
            encrypted = self.cipher.protect(value.encode("utf-8"))
        except DpapiUnavailableError:
            raise
        except SecretRepositoryError:
            raise
        except Exception as error:  # noqa: BLE001 - 不暴露秘密值
            raise SecretRepositoryError(
                f"API Key 加密失败（{type(error).__name__}）"
            ) from None
        if not encrypted:
            raise SecretRepositoryError("API Key 加密失败")

        payload = {
            "schemaVersion": SECRET_SCHEMA_VERSION,
            "algorithm": DPAPI_ALGORITHM,
            "ciphertext": base64.b64encode(encrypted).decode("ascii"),
            "keyTail": key_tail(value),
            "provider": str(provider or ""),
            "endpoint": str(endpoint or "").strip(),
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_name(
            f"{self.path.name}.{os.getpid()}.{id(self)}.tmp"
        )
        try:
            temporary.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            try:
                os.chmod(temporary, 0o600)
            except OSError:
                pass
            os.replace(temporary, self.path)
        except OSError as error:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
            raise SecretRepositoryError("密钥库写入失败") from error
        return self.public_state()
