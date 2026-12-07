class RateLimiter:
    def __init__(self, limit):
        self.limit = limit
        self.count = 0
