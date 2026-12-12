"""Failures callers can branch on. The code is the contract."""


class PackError(Exception):
    def __init__(self, code: str, **details: object) -> None:
        self.code = code
        self.details = details
        super().__init__(code)
