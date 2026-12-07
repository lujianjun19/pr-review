import os


def load_port():
    return int(os.environ.get("PORT", "8080"))
