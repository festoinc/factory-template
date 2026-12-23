# Example custom member image (phase 12).
#
# The administrator controls this recipe and everything in images/qa/ (the build
# context). Custom images receive member credentials at runtime, so only build
# trusted recipes. Extend one of the built-in member images so the factory
# entrypoint, health check, root-compatible user, Node 24, Pi and /app runtime
# files remain available.
#
# Installer compatibility checks cannot establish whether a custom image is
# trustworthy. Standard team-member profiles do not require an images/ directory.
FROM team-member:debian-full

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pip \
    && rm -rf /var/lib/apt/lists/*
