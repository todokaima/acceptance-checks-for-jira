# A testclient database with its schema and data baked in (the build context is the service's db/ folder)
FROM postgres:17-alpine
COPY init.sql /docker-entrypoint-initdb.d/init.sql
