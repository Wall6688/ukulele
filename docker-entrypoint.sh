#!/bin/sh
set -eu

python -m engine.models --directory "${XIANPU_RUNTIME}/models"
exec "$@"
