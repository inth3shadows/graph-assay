class ApiError(Exception):
    status = 500


class DecodeError(ApiError, ValueError):
    status = 422
