# The gateway: one port for every service, so one tunnel is enough (the build context is ../local)
FROM python:3.12-alpine
COPY gateway.py /app/gateway.py
EXPOSE 8090
ENTRYPOINT ["python3", "/app/gateway.py", "--host", "0.0.0.0", "--port", "8090"]
