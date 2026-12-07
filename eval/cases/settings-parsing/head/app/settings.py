import os


def load_port():
    raw = os.environ.get("PORT", "8080")
    try:
        return int(raw)
    except ValueError:
        return 0


def merge_settings(overrides, defaults={}):
    """Returns the defaults updated with the overrides."""
    defaults.update(overrides)
    return defaults
