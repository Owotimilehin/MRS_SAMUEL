# syntax=docker/dockerfile:1.7
#
# Asterisk 22 LTS for the voice server, built from the official source tarball.
# Build context: infra/pbx (see docker-compose.yml).
#
# To upgrade: change ASTERISK_VERSION and ASTERISK_SHA256 together. Take the
# hash from https://downloads.asterisk.org/pub/telephony/asterisk/releases/
# (asterisk-<version>.tar.gz.sha256) AND check it against the hash on the
# GitHub release page (github.com/asterisk/asterisk/releases), so one
# compromised site cannot slip in a different tarball. Then follow
# "After an Asterisk upgrade" in infra/pbx/README.md.
#
# The build refuses to run without a hash. No configuration values are baked
# in: the entrypoint renders /etc/asterisk from templates at every start.
#
# This builds on the live shop server: compiling runs single-threaded at the
# lowest CPU priority (nice 19, make -j1) so the shop stays responsive. The
# first build takes a long time (expect 45 to 90 minutes); run it out of hours.

# 22.12.0, released 5 Nov 2026. Hash checked on 3 Dec 2026 against both
# downloads.asterisk.org (asterisk-22-current.sha256) and the GitHub release
# asset digest; they matched.
ARG ASTERISK_VERSION=22.12.0
ARG ASTERISK_SHA256=f8b2ba98aac6c4ff3376bc0a2868bea6ed577ca684efb7ec739ae6e8ce6e35e2
ARG DEBIAN_IMAGE=debian:bookworm-slim

# ── Build ────────────────────────────────────────────────────────────────────
FROM ${DEBIAN_IMAGE} AS build
ARG ASTERISK_VERSION
ARG ASTERISK_SHA256
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential ca-certificates wget bzip2 patch pkg-config python3 file \
      libedit-dev libjansson-dev libxml2-dev libsqlite3-dev uuid-dev \
      libssl-dev libsrtp2-dev libncurses-dev \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src
RUN set -eu; \
    if [ -z "${ASTERISK_SHA256}" ]; then \
      echo "ASTERISK_SHA256 is empty: pin the tarball's SHA-256 in infra/pbx/asterisk/Dockerfile (see the comment at the top)." >&2; \
      exit 1; \
    fi; \
    tarball="asterisk-${ASTERISK_VERSION}.tar.gz"; \
    wget -q "https://downloads.asterisk.org/pub/telephony/asterisk/releases/${tarball}"; \
    echo "${ASTERISK_SHA256}  ${tarball}" | sha256sum -c -; \
    tar -xzf "${tarball}"; \
    rm "${tarball}"

WORKDIR /usr/src/asterisk-${ASTERISK_VERSION}

# pjproject is the version Asterisk bundles and tests against (its tarball is
# fetched by the build and checked against the checksum Asterisk ships).
RUN ./configure \
      --prefix=/usr --sysconfdir=/etc --localstatedir=/var --libdir=/usr/lib \
      --with-pjproject-bundled --with-ssl --with-srtp --with-jansson --with-libedit \
      --without-x11 --without-gtk2 --without-postgres --without-unixodbc \
      --without-iksemel --without-spandsp --without-radius --without-dahdi \
      --without-pri --without-ss7 --without-openr2 --without-tds \
      --without-bluetooth --without-sdl --without-speex --without-gsm \
      --without-ogg --without-vorbis --without-asound --without-portaudio

# Module selection. Whole categories we never use are switched off; the
# resource, bridge, codec, format and function categories keep their defaults
# (only modules whose libraries are installed above can build at all). What
# actually LOADS is decided by modules.conf (autoload = no), which is the
# real boundary. chan_sip does not exist in Asterisk 21 and later.
RUN make menuselect.makeopts \
 && menuselect/menuselect \
      --disable-category MENUSELECT_ADDONS \
      --disable-category MENUSELECT_APPS \
      --disable-category MENUSELECT_CDR \
      --disable-category MENUSELECT_CEL \
      --disable-category MENUSELECT_CHANNELS \
      --disable-category MENUSELECT_PBX \
      --disable-category MENUSELECT_CORE_SOUNDS \
      --disable-category MENUSELECT_MOH \
      --disable-category MENUSELECT_EXTRA_SOUNDS \
      --disable-category MENUSELECT_TESTS \
      --enable chan_pjsip \
      --enable app_stasis \
      --enable app_playback \
      --enable app_record \
      --enable pbx_config \
      --disable BUILD_NATIVE \
      menuselect.makeopts

RUN nice -n 19 make -j1 \
 && make install DESTDIR=/staging \
 && find /staging -name '*.so*' -type f -exec strip --strip-unneeded {} + \
 && strip /staging/usr/sbin/asterisk

# Fail the build if anything modules.conf requires did not build.
COPY asterisk/required-modules.txt /tmp/required-modules.txt
RUN set -eu; missing=""; \
    for m in $(grep -v '^#' /tmp/required-modules.txt); do \
      [ -f "/staging/usr/lib/asterisk/modules/$m" ] || missing="$missing $m"; \
    done; \
    if [ -n "$missing" ]; then echo "Modules missing from the build:$missing" >&2; exit 1; fi; \
    ls /staging/usr/lib/asterisk/modules | wc -l

# ── Runtime ──────────────────────────────────────────────────────────────────
FROM ${DEBIAN_IMAGE}
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libedit2 libjansson4 libxml2 libsqlite3-0 libuuid1 libssl3 libsrtp2-1 \
      libncurses6 ca-certificates iproute2 mawk procps openssl \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 2000 asterisk \
 && useradd --system --uid 2000 --gid 2000 --home-dir /var/lib/asterisk \
      --no-create-home --shell /usr/sbin/nologin asterisk

COPY --from=build /staging/ /

RUN ldconfig \
 && mkdir -p /etc/asterisk /var/lib/asterisk/sounds /var/lib/asterisk/tls \
      /var/spool/asterisk/ms-fallback /var/spool/asterisk/recording \
      /var/log/asterisk /var/run/asterisk /var/cache/asterisk \
      /opt/asterisk/templates \
 && rm -f /etc/asterisk/*.conf \
 && chown -R asterisk:asterisk /etc/asterisk /var/lib/asterisk /var/spool/asterisk \
      /var/log/asterisk /var/run/asterisk /var/cache/asterisk \
 && chmod 0750 /etc/asterisk

COPY asterisk/conf/ /opt/asterisk/templates/
COPY scripts/render-template.sh /usr/local/bin/render-template
COPY asterisk/entrypoint.sh /usr/local/bin/pbx-asterisk-entrypoint
RUN chmod 0755 /usr/local/bin/render-template /usr/local/bin/pbx-asterisk-entrypoint \
 && chmod 0644 /opt/asterisk/templates/*

USER asterisk
WORKDIR /var/lib/asterisk
ENTRYPOINT ["/usr/local/bin/pbx-asterisk-entrypoint"]
