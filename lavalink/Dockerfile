FROM eclipse-temurin:17-jre-alpine
WORKDIR /app

ARG LAVALINK_VERSION=4.0.8
ARG LAVALINK_SHA256=1b86bd96d3eafcbd2f71acd34234ad4e538eb70ac18b7edb6143501f2e4257d6

# Download Lavalink v4 jar and verify SHA-256 checksum
RUN wget -q -O Lavalink.jar \
  "https://github.com/lavalink-devs/Lavalink/releases/download/${LAVALINK_VERSION}/Lavalink.jar" \
  && echo "${LAVALINK_SHA256}  Lavalink.jar" | sha256sum -c -

COPY application.yml .

# Plugins are auto-downloaded on first start into this dir; run as non-root user
RUN addgroup -S lavalink && adduser -S -G lavalink lavalink \
  && mkdir -p plugins logs \
  && chown -R lavalink:lavalink /app

USER lavalink

EXPOSE 2333

# -Xmx256m keeps memory under Fly.io free tier limit
ENTRYPOINT ["java", "-Xmx256m", "-jar", "Lavalink.jar"]
