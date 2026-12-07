"""Build Otra Vuelta's read-only catalog from the MusicBrainz CC0 core dump."""
import argparse
import os
import re
import sqlite3
import tarfile
import unicodedata
from pathlib import Path

# Columns selected from SCHEMA_SEQUENCE 31, in the source dump's COPY order.
TABLES = {
    'release': ('id INTEGER PRIMARY KEY, gid TEXT, title TEXT, artist INTEGER, album INTEGER, packaging INTEGER, language INTEGER, barcode TEXT, variant TEXT', (0, 1, 2, 3, 4, 6, 7, 9, 10)),
    'release_group': ('id INTEGER PRIMARY KEY, gid TEXT, kind INTEGER', (0, 1, 4)),
    'artist_credit': ('id INTEGER PRIMARY KEY, name TEXT', (0, 1)),
    'release_country': ('release INTEGER, area INTEGER, year INTEGER, month INTEGER, day INTEGER', (0, 1, 2, 3, 4)),
    'release_unknown_country': ('release INTEGER, year INTEGER, month INTEGER, day INTEGER', (0, 1, 2, 3)),
    'release_label': ('release INTEGER, label INTEGER, catalog TEXT', (1, 2, 3)),
    'label': ('id INTEGER PRIMARY KEY, name TEXT', (0, 2)),
    'release_group_primary_type': ('id INTEGER PRIMARY KEY, name TEXT', (0, 1)),
    'release_packaging': ('id INTEGER PRIMARY KEY, name TEXT', (0, 1)),
    'medium': ('id INTEGER PRIMARY KEY, release INTEGER, position INTEGER, format INTEGER', (0, 1, 2, 3)),
    'medium_format': ('id INTEGER PRIMARY KEY, name TEXT', (0, 1)),
    'track': ('id INTEGER PRIMARY KEY, medium INTEGER, position INTEGER, title TEXT, length INTEGER', (0, 3, 4, 6, 8)),
    'language': ('id INTEGER PRIMARY KEY, code TEXT', (0, 1)),
    'iso_3166_1': ('area INTEGER, code TEXT', (0, 1)),
}

COPY_ESCAPES = {'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t', 'v': '\v'}


def copy_value(field):
    if field == r'\N':
        return None
    return re.sub(r'\\(.)', lambda m: COPY_ESCAPES.get(m[1], m[1]), field) if '\\' in field else field


def folded(value):
    return ''.join(c for c in unicodedata.normalize('NFD', value or '') if not unicodedata.combining(c)).lower().strip()


def normalized_catalog(value):
    return ''.join(c for c in (value or '').lower() if c.isalnum())


def load_table(db, source, name):
    schema, indexes = TABLES[name]
    extra = ', search_key TEXT NOT NULL' if name in {'release', 'artist_credit', 'release_label'} else ''
    db.execute(f'CREATE TABLE {name} ({schema}{extra})')
    placeholders = ','.join('?' for _ in range(len(indexes) + bool(extra)))
    def rows():
        for raw in source:
            fields = raw.decode('utf8').removesuffix('\n').split('\t')
            values = [copy_value(fields[i]) for i in indexes]
            if name == 'release':
                values.append(folded(values[2]))
            elif name == 'artist_credit':
                values.append(folded(values[1]))
            elif name == 'release_label':
                values.append(normalized_catalog(values[2]))
            yield values
    count = db.executemany(f'INSERT INTO {name} VALUES ({placeholders})', rows()).rowcount
    db.commit()
    print(f'{name}: {count:,}', flush=True)


def build(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + '.building')
    if partial.exists():
        raise SystemExit(f'Ya existe {partial}. Revisa el estado de la importación previa.')
    db = sqlite3.connect(partial)
    try:
        db.executescript('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-160000;')
        seen = set()
        sequence = None
        with tarfile.open(source, 'r|bz2') as dump:
            for member in dump:
                if not member.isfile():
                    continue
                name = Path(member.name).name
                if name == 'SCHEMA_SEQUENCE':
                    sequence = dump.extractfile(member).read().strip()
                    if sequence != b'31':
                        raise ValueError(f'Esquema no compatible: {sequence!r}.')
                elif name in TABLES:
                    if name in seen:
                        raise ValueError(f'Tabla duplicada: {name}')
                    load_table(db, dump.extractfile(member), name)
                    seen.add(name)
        if sequence != b'31' or seen != set(TABLES):
            raise ValueError(f'Dump incompleto. Faltan {sorted(set(TABLES) - seen)} o SCHEMA_SEQUENCE.')
        db.executescript('''
            CREATE UNIQUE INDEX release_gid ON release(gid);
            CREATE INDEX release_title ON release(search_key, artist);
            CREATE INDEX release_artist ON release(artist);
            CREATE INDEX release_barcode ON release(barcode) WHERE barcode IS NOT NULL;
            CREATE INDEX release_album ON release(album);
            CREATE UNIQUE INDEX group_gid ON release_group(gid);
            CREATE INDEX artist_search ON artist_credit(search_key);
            CREATE INDEX date_release ON release_country(release, year);
            CREATE INDEX unknown_date ON release_unknown_country(release, year);
            CREATE INDEX country_area ON iso_3166_1(area);
            CREATE INDEX label_release ON release_label(release);
            CREATE INDEX label_catalog ON release_label(search_key);
            CREATE INDEX medium_release ON medium(release, position);
            CREATE INDEX track_medium ON track(medium, position);
            ANALYZE;
            PRAGMA user_version=1;
        ''')
    finally:
        db.close()
    os.replace(partial, target)
    print(f'Catálogo disponible: {target}', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dump', type=Path)
    parser.add_argument('database', type=Path)
    args = parser.parse_args()
    build(args.dump, args.database)
