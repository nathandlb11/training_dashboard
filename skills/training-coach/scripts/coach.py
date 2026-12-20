#!/usr/bin/env python3
"""Interroge l'API de l'appli d'entraînement. Adresse et jeton : config.json, à côté de SKILL.md."""
import argparse
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

CONFIG = Path(__file__).resolve().parent.parent / "config.json"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Une redirection enverrait le jeton à une autre adresse."""

    def redirect_request(self, *args):
        return None


def stop(message):
    sys.exit(f"Erreur : {message}")


def load_config():
    try:
        config = json.loads(CONFIG.read_text(encoding="utf-8"))
        url, token = config["url"].rstrip("/"), config["token"].strip()
    except FileNotFoundError:
        stop("config.json absent : copie config.example.json et renseigne url et token.")
    except (ValueError, KeyError, AttributeError):
        stop("config.json illisible : il faut url et token.")
    host = urllib.parse.urlsplit(url)
    if host.scheme != "https" and host.hostname not in ("localhost", "127.0.0.1"):
        stop("l'adresse de l'appli doit commencer par https://")
    return url, token, config


def athlete_list(config):
    """Athlètes de config.json : {nom: {"id": ..., "notes": ...}} (ou simplement {nom: id})."""
    athletes = config.get("athletes") or {}
    if not isinstance(athletes, dict):
        stop("config.json : athletes doit associer un nom à un identifiant.")
    return {name: entry if isinstance(entry, dict) else {"id": entry} for name, entry in athletes.items()}


def athlete_id(config, wanted):
    """Nom (sans tenir compte des majuscules) ou identifiant Intervals.icu."""
    wanted = str(wanted or config.get("athlete") or "0").strip()
    for name, entry in athlete_list(config).items():
        if name.casefold() == wanted.casefold():
            return str(entry.get("id", ""))
    if wanted == "0" or re.fullmatch(r"i\d+", wanted):
        return wanted
    stop(f"athlète « {wanted} » inconnu. Athlètes de config.json : {', '.join(athlete_list(config)) or 'aucun'}.")


def show_athletes():
    config = load_config()[2]
    default = athlete_id(config, None)
    for name, entry in athlete_list(config).items():
        mark = " (par défaut)" if str(entry.get("id")) == default else ""
        print(f"{name} | {entry.get('id')}{mark} | {entry.get('notes') or 'aucune note'}")


def call(path, athlete=None, query=None, body=None):
    url, token, config = load_config()
    params = {"athlete": athlete_id(config, athlete), **(query or {})}
    request = urllib.request.Request(
        f"{url}/api/coach/{path}?{urllib.parse.urlencode(params)}",
        data=None if body is None else json.dumps(body).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "training-coach-skill"},
    )
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=90) as response:
            print(response.read().decode("utf-8").strip())
    except urllib.error.HTTPError as error:
        text = error.read().decode("utf-8", "replace").strip()
        if text.startswith("Erreur :"):
            sys.exit(text)
        stop(f"réponse {error.code} inattendue : vérifie l'adresse, et l'accès réseau s'il s'agit d'un proxy.")
    except (urllib.error.URLError, TimeoutError) as error:
        stop(f"appli injoignable ({getattr(error, 'reason', error)}). Accès réseau bloqué ou adresse fausse.")


def read_sessions(path):
    try:
        text = sys.stdin.read() if path == "-" else Path(path).read_text(encoding="utf-8")
        data = json.loads(text)
    except (OSError, ValueError) as error:
        stop(f"fichier de séances illisible ({error}).")
    return data["seances"] if isinstance(data, dict) and "seances" in data else data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--athlete", help="nom dans config.json ou identifiant (i123456) ; sinon l'athlète par défaut")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("athletes", help="athlètes de config.json et leurs notes")
    commands.add_parser("etat", help="état actuel")
    for name in ("periode", "seances", "bien-etre"):
        sub = commands.add_parser(name)
        sub.add_argument("debut", help="AAAA-MM-JJ")
        sub.add_argument("fin", help="AAAA-MM-JJ")
    commands.add_parser("seance").add_argument("activity_id")
    records = commands.add_parser("records")
    records.add_argument("sport", choices=["Run", "Ride"])
    records.add_argument("periode", nargs="?", default="90d", choices=["42d", "90d", "180d", "1y"])
    commands.add_parser("bibliotheque")
    commands.add_parser("prediction", help="course visée : forme, chrono prédit et détail du calcul")
    trail = commands.add_parser("prediction-trail", help="chrono trail sur un parcours, calé sur les trails passés")
    trail.add_argument("distance_km")
    trail.add_argument("dplus", help="D+ en m")
    trail.add_argument("nom", nargs="?", default="")
    trail.add_argument("--inclure", default="", help="ids d'activité à ajouter, séparés par des virgules")
    trail.add_argument("--exclure", default="", help="ids d'activité à retirer, séparés par des virgules")
    commands.add_parser("courses", help="courses du calendrier (un an avant, un an après), avec leur event_id")
    course = commands.add_parser("course", help="ajoute une course au calendrier ; aperçu seul sans --confirme")
    course.add_argument("date", help="AAAA-MM-JJ (passée ou à venir)")
    course.add_argument("nom")
    course.add_argument("priorite", choices=["A", "B", "C"])
    course.add_argument("type", choices=["route", "trail"])
    course.add_argument("distance_km")
    course.add_argument("--dplus", default=None, help="D+ en m")
    course.add_argument("--confirme", action="store_true", help="l'utilisateur a validé cette course")
    course.add_argument("--id", default=None, help="event_id d'une course existante : la modifie au lieu d'en ajouter une")
    commands.add_parser("proposer", help="contrôle des séances, sans rien écrire").add_argument("fichier", help="JSON, ou - pour l'entrée standard")
    add = commands.add_parser("ajouter", help="écrit les séances dans le calendrier")
    add.add_argument("fichier", help="JSON, ou - pour l'entrée standard")
    add.add_argument("--confirme", action="store_true", help="l'utilisateur a validé ces séances")
    rename = commands.add_parser("renommer", help="renomme une séance à venir ; aperçu seul sans --confirme")
    rename.add_argument("event_id")
    rename.add_argument("nom")
    rename.add_argument("--confirme", action="store_true", help="l'utilisateur a validé ce renommage")
    remove = commands.add_parser("supprimer", help="supprime des séances à venir ; aperçu seul sans --confirme")
    remove.add_argument("event_id", nargs="+")
    remove.add_argument("--confirme", action="store_true", help="l'utilisateur a validé ces suppressions")
    args = parser.parse_args()

    if args.command == "athletes":
        show_athletes()
    elif args.command in ("periode", "seances", "bien-etre"):
        call(args.command, args.athlete, {"debut": args.debut, "fin": args.fin})
    elif args.command == "seance":
        call(f"seances/{urllib.parse.quote(args.activity_id, safe='')}", args.athlete)
    elif args.command == "prediction":
        call("prediction", args.athlete, {})
    elif args.command == "prediction-trail":
        call("prediction-trail", args.athlete, {"distance_km": args.distance_km, "dplus": args.dplus, "nom": args.nom, "inclure": args.inclure, "exclure": args.exclure})
    elif args.command == "course":
        call(f"course/{urllib.parse.quote(args.id, safe='')}" if args.id else "course", args.athlete, body={"date": args.date, "nom": args.nom, "priorite": args.priorite, "type": args.type,
                                           "distance_km": args.distance_km, "dplus": args.dplus, "confirme": args.confirme})
    elif args.command == "records":
        call("records", args.athlete, {"sport": args.sport, "periode": args.periode})
    elif args.command == "proposer":
        call("proposition", args.athlete, body={"seances": read_sessions(args.fichier)})
    elif args.command == "ajouter":
        if not args.confirme:
            stop("ajoute --confirme, seulement après l'accord de l'utilisateur sur ces séances.")
        call("calendrier", args.athlete, body={"seances": read_sessions(args.fichier), "confirme": True})
    elif args.command == "renommer":
        call("renommage", args.athlete, body={"renommages": [{"id": args.event_id, "nom": args.nom}], "confirme": args.confirme})
    elif args.command == "supprimer":
        call("suppression", args.athlete, body={"ids": args.event_id, "confirme": args.confirme})
    else:
        call(args.command, args.athlete)


if __name__ == "__main__":
    main()
