FROM python:3.11-slim AS builder

WORKDIR /build
COPY requirements.lock.txt .
# ruleid: pip-install-without-hashes
RUN pip install --no-cache-dir --prefix=/install -r requirements.lock.txt

FROM public.ecr.aws/lambda/python:3.12 AS lambda
COPY requirements-parse-and-chunk.lock.txt /tmp/
# ruleid: pip-install-without-hashes
RUN pip install --only-binary=:all: --no-cache-dir -r /tmp/requirements-parse-and-chunk.lock.txt --target /tmp/python

FROM python:3.11-slim AS hashed
COPY requirements.lock.txt .
# ok: pip-install-without-hashes
RUN pip install --require-hashes --no-deps --no-cache-dir -r requirements.lock.txt
