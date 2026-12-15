FROM golang:1.27.3-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY internal/acquiring internal/acquiring
COPY services/alfa-emulator services/alfa-emulator
RUN CGO_ENABLED=0 GOMAXPROCS=2 go build -p=1 -trimpath -o /emulator ./services/alfa-emulator/cmd
FROM alpine:3.22
RUN mkdir /data && chown 10001:10001 /data
COPY --from=build /emulator /emulator
USER 10001
ENTRYPOINT ["/emulator"]
