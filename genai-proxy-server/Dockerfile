# Base images are pinned by digest (multi-arch index); bump the tag and the digest together
# (docker buildx imagetools inspect <image>:<tag>).

# Stage 1: Build
FROM gradle:8.5-jdk17@sha256:7704366590930c03de7e514008ba3d7b7031b92591bd5a74fae79c16f3a17726 AS build
WORKDIR /app

# Copy gradle files
COPY build.gradle.kts settings.gradle.kts gradle.properties ./
COPY gradle ./gradle

# Download dependencies (cached layer)
RUN gradle dependencies --no-daemon

# Copy source code
COPY src ./src

# Build the application
RUN gradle buildFatJar --no-daemon

# Stage 2: Runtime
# Non-Alpine (Amazon Linux) to avoid musl DNS/network hangs
FROM amazoncorretto:27@sha256:4f35061303825b9e3f191d84ed24cde7420ca84a718cb4260bbef4d65988a487

WORKDIR /app

# Copy the built JAR from build stage
COPY --from=build /app/build/libs/*-all.jar app.jar

# Expose the port your Ktor app runs on
EXPOSE 8080

# The heap stays at half the Fly VM's 1024 MB (fly.toml, fly.production.toml): raise both together.
ENV JAVA_OPTS="-Xmx512m -Xms256m"

# The server runs as an unprivileged user that owns nothing in the image: app.jar is root-owned
# and read-only to it, and HOME points at /tmp, the one place it may write.
ENV HOME=/tmp
USER 10001:10001

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=40s --retries=3 \
  CMD curl -fsS http://localhost:8080/health || exit 1

# Run the application
ENTRYPOINT ["sh", "-c", "java $JAVA_OPTS -jar app.jar"]