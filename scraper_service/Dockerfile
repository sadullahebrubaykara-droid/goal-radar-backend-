FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1
ARG FLASHSCORE_COMMIT=31a24f64bc7d5a63d5bbd84e32167f2377924237

RUN apt-get update \
    && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 https://github.com/omkarcloud/flashscore-scraper.git /opt/flashscore-scraper \
    && cd /opt/flashscore-scraper \
    && git fetch --depth 1 origin ${FLASHSCORE_COMMIT} \
    && git checkout ${FLASHSCORE_COMMIT} \
    && python -m pip install --no-cache-dir -r requirements.txt

WORKDIR /opt/flashscore-scraper
COPY scraper_service/secure_run.py /app/secure_run.py
COPY scraper_service/README.md /app/README.md
COPY scraper_service/UPSTREAM-LICENSE /app/UPSTREAM-LICENSE

EXPOSE 8000
CMD ["python", "/app/secure_run.py"]
