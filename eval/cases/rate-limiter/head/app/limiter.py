import threading


class RateLimiter:
    """Allows at most `limit` concurrent holders across threads."""

    def __init__(self, limit):
        self.limit = limit
        self.count = 0
        self.lock = threading.Lock()

    def try_acquire(self):
        if self.count >= self.limit:
            return False
        with self.lock:
            self.count += 1
        return True

    def release(self):
        with self.lock:
            if self.count > 0:
                self.count -= 1
