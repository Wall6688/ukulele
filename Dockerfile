ARG XIANPU_BASE_IMAGE=python:3.11-slim-bookworm
FROM ${XIANPU_BASE_IMAGE}

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    MPLBACKEND=Agg \
    MPLCONFIGDIR=/tmp/xianpu-matplotlib \
    NUMBA_CACHE_DIR=/tmp/xianpu-numba \
    XIANPU_RUNTIME=/var/lib/xianpu \
    XIANPU_HOST=0.0.0.0 \
    XIANPU_PORT=8765

RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Retries=3 update \
    && apt-get install -y --no-install-recommends fonts-noto-cjk libgomp1 libsndfile1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements-docker.txt /tmp/requirements-docker.txt
RUN python -m pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu 'torch==2.5.1+cpu' \
    && python -m pip install --no-cache-dir -r /tmp/requirements-docker.txt \
    && python -m pip install --no-cache-dir --no-deps 'basic-pitch==0.4.0'

COPY server.py docker-entrypoint.sh ./
COPY engine/ engine/
COPY vendor/ vendor/
COPY web/ web/
RUN install -m 755 vendor/sfizz/sfizz_render /usr/local/bin/sfizz_render \
    && sfizz_render --help >/dev/null \
    && test -s vendor/ukulele/ukulele.sfz
RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin xianpu \
    && mkdir -p /var/lib/xianpu/data /var/lib/xianpu/models \
    && chown -R xianpu:xianpu /var/lib/xianpu \
    && sed -i 's/\r$//' docker-entrypoint.sh \
    && chmod 755 docker-entrypoint.sh

USER xianpu
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=10m --retries=3 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ['XIANPU_PORT'] + '/healthz', timeout=3).close()"
ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["python", "server.py"]
