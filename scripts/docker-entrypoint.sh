#!/bin/sh
set -e

# /opt/venv survives volume mount .:/app; use venv Python for -m (shebangs in bin/ point to system python3.12)
PYTHON=/opt/venv/bin/python
echo "Ensuring data directories exist..."
mkdir -p /data/media /data/logs

if [ "${SERVICE_ROLE}" = "celery-worker" ]; then
  echo "Starting Celery worker..."
  # Compose passes a whole "celery ... worker <options>" command. Beta.26
  # discarded it entirely, so the shipped compose resource flags never
  # took effect (issue #693). Keep only the options after "worker" and
  # append them after the defaults so they win; the concurrency/memory
  # limits come from the env, so a bare invocation (no compose command)
  # gets the bounded defaults too (upstream #743, beta.28). A command
  # that never says "worker" is not a worker invocation — run it
  # verbatim, like every other role's custom command below.
  has_worker=0
  for arg in "$@"; do
    [ "$arg" = "worker" ] && has_worker=1
  done
  if [ $# -gt 0 ] && [ "$has_worker" = "0" ]; then
    echo "Executing custom command: $*"
    exec "$@"
  fi
  while [ $# -gt 0 ]; do
    arg="$1"
    shift
    [ "$arg" = "worker" ] && break
  done
  exec "$PYTHON" -m celery -A app.core.celery_app worker \
    --loglevel=info \
    --concurrency="${CELERY_WORKER_CONCURRENCY:-1}" \
    --max-memory-per-child="${CELERY_WORKER_MAX_MEMORY_PER_CHILD_KB:-300000}" \
    --max-tasks-per-child="${CELERY_WORKER_MAX_TASKS_PER_CHILD:-200}" \
    "$@"
elif [ "${SERVICE_ROLE}" = "celery-beat" ]; then
  # Same discard bug as the worker (#693): a compose command replaces the
  # default beat invocation instead of being ignored (upstream #743 only
  # fixed the worker).
  if [ $# -gt 0 ]; then
    echo "Executing custom command: $*"
    exec "$@"
  fi
  echo "Starting Celery beat..."
  exec "$PYTHON" -m celery -A app.core.celery_app beat --loglevel=info --scheduler redbeat.RedBeatScheduler --pidfile=/tmp/celerybeat.pid
elif [ "${SERVICE_ROLE}" = "plus-service" ]; then
  echo "Starting Journiv Plus standalone service on port ${APP_PORT:-8000}..."
  # NOTE: No migrations — schema management is owned by the main 'app' role.
  # Required env vars: DB_DRIVER/POSTGRES_PASSWORD (or DATABASE_URL), SECRET_KEY.
  exec "$PYTHON" -m uvicorn app.plus.standalone:app \
    --host 0.0.0.0 \
    --port "${APP_PORT:-8000}" \
    --workers "${UVICORN_WORKERS:-1}" \
    --log-level info
elif [ "${SERVICE_ROLE}" = "admin-cli" ]; then
  if [ $# -eq 0 ]; then
    echo "Starting admin-cli in idle mode (sleep infinity)..."
    exec sleep infinity
  fi
  # If arguments provided, they will be handled by the custom command block below
fi

# For app role or custom commands, we typically want migrations and seeds
if [ "${SERVICE_ROLE:-app}" = "app" ] || [ $# -gt 0 ]; then
  echo "Running database migrations in entrypoint script..."
  "$PYTHON" -c "from alembic.config import main; main(['upgrade', 'head'])"

  echo "Seeding initial data in entrypoint script..."
  SKIP_DATA_SEEDING=false "$PYTHON" -c "from app.core.database import seed_initial_data; seed_initial_data()"
fi

# If a custom command was passed (e.g. from docker-compose 'command' or 'docker run'), execute it
if [ $# -gt 0 ]; then
  echo "Executing custom command: $*"
  exec "$@"
fi

# Default behavior: Start Gunicorn if role is 'app'
if [ "${SERVICE_ROLE:-app}" = "app" ]; then
  RELOAD_FLAG=""
  if [ "${ENVIRONMENT}" = "development" ]; then
    echo "Starting Gunicorn in development mode with hot reload..."
    RELOAD_FLAG="--reload"
  else
    echo "Starting Gunicorn..."
  fi

  exec "$PYTHON" -m gunicorn app.main:app \
    ${RELOAD_FLAG} \
    -w ${GUNICORN_WORKERS:-2} \
    -k uvicorn.workers.UvicornWorker \
    --worker-connections 1000 \
    --max-requests 1000 \
    --max-requests-jitter 100 \
    --timeout ${GUNICORN_TIMEOUT:-300} \
    --access-logfile - \
    -b 0.0.0.0:8000
else
  echo "Service role '${SERVICE_ROLE}' has no default command. Exiting."
  exit 1
fi
