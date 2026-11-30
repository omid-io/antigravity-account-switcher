import sys

try:
    import gi

    gi.require_version("Secret", "1")
    from gi.repository import GLib, Secret
except (ImportError, ValueError):
    sys.exit(2)


def main(action):
    service = Secret.Service.get_sync(Secret.ServiceFlags.LOAD_COLLECTIONS)
    # Antigravity's go-keyring prefers the login collection over the default alias.
    collections = service.get_collections() or []
    login_path = "/org/freedesktop/secrets/collection/login"
    collection = next((item for item in collections if item.get_object_path() == login_path), None)
    if collection is None:
        collection = Secret.Collection.for_alias_sync(
            service, "default", Secret.CollectionFlags.NONE
        )
    if collection is None:
        return 3

    attributes = {"service": "gemini", "username": "antigravity"}
    flags = Secret.SearchFlags.ALL | Secret.SearchFlags.UNLOCK
    if action == "read":
        flags |= Secret.SearchFlags.LOAD_SECRETS
    items = collection.search_sync(None, attributes, flags)
    if len(items) > 1 or collection.get_locked():
        return 3

    if action == "read":
        if items:
            value = items[0].get_secret()
            text = value.get_text() if value is not None else None
            if text is None:
                return 3
            sys.stdout.buffer.write(text.encode("utf-8"))
        return 0

    value = Secret.Value.new(sys.stdin.buffer.read().decode("utf-8"), -1, "text/plain")
    if items:
        return 0 if items[0].set_secret_sync(value) else 3
    item = Secret.Item.create_sync(
        collection, None, attributes, "Password for 'antigravity' on 'gemini'",
        value, Secret.ItemCreateFlags.REPLACE,
    )
    return 0 if item is not None else 3


try:
    sys.exit(main(sys.argv[1]))
except GLib.Error:
    sys.exit(3)
