#
# x402-doctor — single-file binary image (multi-stage, zero runtime deps).
#
# Stage 1 compiles src/cli.ts with `bun build --compile` inside the pinned
# oven/bun image. There is no dependency-resolution step (zero runtime
# dependencies; no node_modules, no tsconfig.json). Stage 2 contains only the
# standalone binary on distroless (no shell, no package manager, non-root user).
#
#   docker build -t x402-doctor .
#   docker run --rm x402-doctor --version
#   docker run --rm x402-doctor rules --format json
#   docker run --rm -v "$PWD/examples:/examples:ro" x402-doctor check-manifest /examples/service.yaml
#   docker run --rm -v "$PWD/examples:/examples:ro" x402-doctor check-catalog /examples
FROM oven/bun:1.4.5 AS build

WORKDIR /build
COPY package.json ./
COPY src ./src
RUN bun build --compile ./src/cli.ts --outfile /out/x402-doctor \
    && test -x /out/x402-doctor

FROM gcr.io/distroless/base-debian12:nonroot

COPY --from=build /out/x402-doctor /usr/local/bin/x402-doctor
USER nonroot:nonroot
ENTRYPOINT ["x402-doctor"]
CMD ["--help"]
