FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TADO_DATA_DIR=/data \
    PORT=8000

WORKDIR /app
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install --no-cache-dir . && mkdir -p /data

# Runs as root because hosts like Railway mount volumes root-owned.
# Mount a persistent volume at /data: it holds the tado token and Claude's sign-ins.
EXPOSE 8000
CMD ["tado-mcp", "http"]
