FROM python:3.12-slim-bookworm
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /app
COPY integrations/photo-agent/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt && mkdir /state /queue && chown 1000:1000 /state /queue
COPY integrations/photo-agent/ ./photo-agent/
COPY integrations/photo-mail/reader.py ./photo-mail/
USER 1000:1000
CMD ["python", "photo-agent/mail_service.py"]
