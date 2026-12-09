"""Shared input helper for live EPA ZIPs and Pages build partitions."""
from contextlib import contextmanager
import zipfile


@contextmanager
def open_hourly_csv(archive, member, partition=None):
    if partition is not None:
        with partition.open("rb") as handle:
            yield handle
    else:
        with zipfile.ZipFile(archive) as source, source.open(member) as handle:
            yield handle
