#!/usr/bin/env python3
"""Envoie les séances vélo du plan post-SaintéLyon (10 km) vers intervals.icu.

Les cibles sont écrites en % de FTP : intervals.icu convertit en watts à partir
de la FTP saisie dans l'appli (Paramètres > Vélo). Si tu changes ta FTP après la
rampe de S5, les watts de toutes les séances se mettent à jour sans renvoyer quoi que ce soit.

Usage :
    export INTERVALS_API_KEY="ta_cle"          # Paramètres > Développeur
    python3 send_to_intervals.py --dry-run      # affiche sans rien envoyer
    python3 send_to_intervals.py                # séances d'intensité + rampe FTP
    python3 send_to_intervals.py --with-z2      # + toutes les autres séances vélo

Relancer le script met à jour les séances déjà envoyées (clé external_id), sans doublon.
Seule dépendance : la bibliothèque standard de Python 3.8+.
"""
import argparse
import base64
import datetime as dt
import getpass
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = "https://intervals.icu/api/v1"
S1_MONDAY = dt.date(2026, 11, 30)   # lundi de S1
WED, FRI, SAT = 2, 4, 5             # décalage depuis le lundi


def day(week, offset):
    return S1_MONDAY + dt.timedelta(days=7 * (week - 1) + offset)


def mid(lo, hi):
    """Valeur fixe = milieu de la plage prévue au plan (arrondi à l'unité supérieure)."""
    return int((lo + hi) / 2 + 0.5)


def pct(lo, hi):
    return f"{mid(lo, hi)}% FTP"


WARMUP_PCT, REST_PCT, COOLDOWN_PCT = 60, 50, 55   # % fixes de FTP


def interval_session(total, reps, work, rest, lo, hi, warmup=20):
    """Échauffement, reps×(effort, récup), retour au calme pour atteindre la durée totale."""
    cooldown = total - warmup - reps * (work + rest)
    assert cooldown >= 5, (total, reps, work, rest)
    return "\n".join([
        f"- {warmup}m {WARMUP_PCT}% FTP",
        "",
        f"{reps}x",
        f"- {work}m {pct(lo, hi)}",
        f"- {rest}m {REST_PCT}% FTP",
        "",
        f"- {cooldown}m {COOLDOWN_PCT}% FTP",
    ])


def endurance_session(total, lo, hi):
    return f"- {total}m {mid(lo, hi)}% FTP"


def ramp_test():
    # La FTP est ce qu'on mesure : paliers en watts absolus, pas en %.
    steps = "\n".join(f"- 1m {w}w" for w in range(120, 421, 20))
    return f"- 15m 60% FTP\n\n{steps}\n\n- 15m 50% FTP"


# (semaine, décalage jour, nom, durée prévue, description)
QUALITY = [
    (3, SAT, "S3 Vélo tempo 3x6'", 75, interval_session(75, 3, 6, 3, 77, 87)),
    (4, SAT, "S4 Vélo tempo 3x8'", 60, interval_session(60, 3, 8, 3, 81, 89)),
    (5, SAT, "S5 TEST FTP rampe (+20 W/min, FTP = 75% meilleure minute)", 50, ramp_test()),
    (6, SAT, "S6 Sweet-spot 3x10'", 75, interval_session(75, 3, 10, 5, 89, 93)),
    (7, SAT, "S7 Sweet-spot 3x12'", 80, interval_session(80, 3, 12, 5, 91, 95)),
    (8, SAT, "S8 Sweet-spot 2x10' (décharge)", 60, interval_session(60, 2, 10, 5, 89, 89)),
    (9, SAT, "S9 VO2 5x3'", 70, interval_session(70, 5, 3, 3, 109, 115)),
    (10, SAT, "S10 VO2 6x3'", 75, interval_session(75, 6, 3, 3, 111, 117)),
    (11, SAT, "S11 VO2 5x4'", 80, interval_session(80, 5, 4, 4, 109, 115)),
    (12, SAT, "S12 VO2 4x3' (décharge)", 60, interval_session(60, 4, 3, 3, 109, 109)),
    (13, SAT, "S13 VO2 5x4'", 70, interval_session(70, 5, 4, 4, 109, 117)),
    (14, SAT, "S14 VO2 5x3'", 60, interval_session(60, 5, 3, 3, 113, 119)),
    (15, SAT, "S15 VO2 4x2' (affûtage)", 60, interval_session(60, 4, 2, 3, 113, 113)),
]

# Séances vélo faciles (option --with-z2) : Z1 < 55 %, Z2 = 55-75 % (plafond ~73 % = 180 W pour 248 W)
EASY = [
    (1, WED, "S1 Vélo Z1", 45, endurance_session(45, 45, 54)),
    (1, FRI, "S1 Vélo Z1", 45, endurance_session(45, 45, 54)),
    (1, SAT, "S1 Vélo Z1-Z2", 60, endurance_session(60, 55, 68)),
    (2, WED, "S2 Vélo Z2", 60, endurance_session(60, 60, 69)),
    (2, SAT, "S2 Vélo Z2", 75, endurance_session(75, 60, 72)),
] + [
    (w, WED, f"S{w} Vélo Z2", d, endurance_session(d, lo, hi))
    for w, d, lo, hi in [
        (3, 60, 60, 69), (4, 60, 60, 69), (5, 60, 60, 69),
        (6, 75, 62, 72), (7, 75, 62, 72), (8, 60, 62, 72),
        (9, 90, 62, 72), (10, 90, 62, 72), (11, 90, 62, 72),
        (12, 60, 62, 72), (13, 90, 62, 72), (14, 90, 62, 72),
        (15, 60, 62, 72), (16, 45, 60, 69),
    ]
]


def build_events(with_z2):
    sessions = QUALITY + (EASY if with_z2 else [])
    events = []
    for week, offset, name, _minutes, desc in sessions:
        d = day(week, offset)
        events.append({
            "category": "WORKOUT",
            "type": "Ride",
            "start_date_local": f"{d.isoformat()}T00:00:00",
            "name": name,
            "description": desc,
            "external_id": f"10k-2027-s{week:02d}-{d.isoformat()}-{name.split()[1].lower()}",
        })
    return sorted(events, key=lambda e: e["start_date_local"])


def request(method, url, key, body=None):
    token = base64.b64encode(f"API_KEY:{key}".encode()).decode()
    data = json.dumps(body).encode() if body is not None else None
    # Cloudflare (devant intervals.icu) bloque le User-Agent par défaut "Python-urllib/3.x"
    # avec "error code: 1010" : on envoie un User-Agent explicite, comme le fait axios côté Node.
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Basic {token}",
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "training-dashboard/1.0 (send_to_intervals.py)",
    })
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or "null")
    except urllib.error.HTTPError as e:
        sys.exit(f"Erreur HTTP {e.code} sur {method} {url}\n{e.read().decode()[:300]}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--athlete", default=os.environ.get("INTERVALS_ATHLETE_ID", "0"),
                    help="id athlète (défaut 0 = le propriétaire de la clé)")
    ap.add_argument("--with-z2", action="store_true", help="ajoute aussi les séances vélo faciles")
    ap.add_argument("--dry-run", action="store_true", help="affiche les séances sans appeler l'API")
    args = ap.parse_args()

    events = build_events(args.with_z2)

    if args.dry_run:
        for e in events:
            print(f"=== {e['start_date_local'][:10]}  {e['name']}\n{e['description']}\n")
        print(f"{len(events)} séances (simulation, rien envoyé).")
        return

    key = os.environ.get("INTERVALS_API_KEY") or getpass.getpass("Clé API intervals.icu : ")
    root = f"{BASE}/athlete/{urllib.parse.quote(args.athlete)}"

    # Même approche que src/intervalsApi.js (createOrUpdateCalendarEvents) : un seul appel
    # bulk en upsert, dédoublonné par external_id côté intervals.icu.
    result = request("POST", f"{root}/events/bulk?upsert=true", key, events) or []
    for e in events:
        print(f"ok  {e['start_date_local'][:10]}  {e['name']}")
    print(f"\nTerminé : {len(result) or len(events)} séances créées ou mises à jour.")


if __name__ == "__main__":
    main()
