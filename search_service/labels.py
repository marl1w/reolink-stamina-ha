"""Read the camera's own detection labels into a search, using the journal's kind names."""

import re

# Kinds are the panel and relevance journal vocabulary (detections.py). A query word picks
# every kind whose frames could show it: a doorbell press or a face is also a person.
_WORDS = {
    "vehicle": (
        "car cars truck trucks van vans suv suvs vehicle vehicles pickup pickups sedan sedans "
        "minivan minivans jeep jeeps motorcycle motorcycles bus buses taxi"
    ),
    "animal": (
        "dog dogs cat cats pet pets animal animals puppy puppies kitten kittens coyote "
        "coyotes deer fox foxes rabbit rabbits raccoon raccoons"
    ),
    "person": (
        "person people persons man men woman women kid kids child children boy boys girl "
        "girls someone somebody guy guys lady ladies human humans pedestrian intruder"
    ),
    "package": "package packages parcel parcels delivery deliveries box boxes",
    "doorbell": "visitor visitors doorbell",
}
_KINDS = {
    "vehicle": {"vehicle"},
    "animal": {"animal"},
    "person": {"person", "face", "doorbell"},
    "package": {"package"},
    "doorbell": {"doorbell"},
}
_LOOKUP = {word: label for label, words in _WORDS.items() for word in words.split()}
# A toy truck or an RC car is not something a vehicle detector fires on.
_TOY = re.compile(r"\b(?:toy|rc|r/c|remote[ -]control(?:led)?)\s+(?:toy\s+)?\w+", re.IGNORECASE)
KIND = re.compile(r"^[a-z][a-z_]{0,31}$")


def query_kinds(query: str) -> frozenset[str]:
    """Return the detection kinds a query asks for, or nothing for a purely visual search."""
    words = re.findall(r"\b[a-z]+\b", _TOY.sub(" ", query.lower()))
    return frozenset(kind for word in words if word in _LOOKUP for kind in _KINDS[_LOOKUP[word]])


_ARRIVAL = re.compile(
    r"\b(?:arriv(?:e[ds]?|ing|als?)|pull(?:ed|s|ing)? (?:in|up)|"
    r"deliver(?:y|ies|ed|ing)?|drop(?:ped|ping)?[ -]?off|brought|left at)\b",
    re.I,
)


def arrival_query(query: str) -> tuple[str, str | None]:
    """Use a visual description for arrival questions, keeping object qualifiers."""
    kinds = query_kinds(query)
    if not _ARRIVAL.search(query):
        return query, None
    if re.fullmatch(r"(?:amazon|ups|fedex|usps) deliver(?:ed)?", query, re.I):
        return f"{query.split()[0]} courier delivering a package", "package"
    if "vehicle" in kinds:
        if re.fullmatch(r"(?:the )?cars? (?:arriv\w*|pull\w* (?:in|up))(?: home)?", query, re.I):
            return "car arriving home", "vehicle"
        return query, "vehicle"
    if "package" in kinds:
        if re.fullmatch(
            r"(?:(?:my|the|our|a) )?(?:packages?|parcels?|deliveries|delivery|boxes|box)"
            r"(?: (?:get |got |was |were )?(?:arriv\w*|delivered|dropped off))?",
            query,
            re.I,
        ):
            return "a delivery person leaving a cardboard package at the door", "package"
        return query, "package"
    return query, None
