FROM python:3.12-slim

WORKDIR /app

# Install dependencies first so they're cached unless requirements.txt changes.
COPY backend/requirements.txt backend/requirements.txt
RUN pip install --no-cache-dir -r backend/requirements.txt

# backend/server.py serves the static frontend from ../frontend/public (see backend/src/server.py), so
# both directories must keep this same relative layout.
COPY backend ./backend
COPY frontend ./frontend

ENV PYTHONUNBUFFERED=1
ENV PORT=8080
EXPOSE 8080

CMD ["python", "backend/server.py"]
