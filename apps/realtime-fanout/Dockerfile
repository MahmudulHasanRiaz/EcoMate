# Dark service: not referenced by any compose/stack file yet.
FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /realtime-fanout .

FROM alpine:3.20
RUN adduser -D -H fanout
USER fanout
COPY --from=build /realtime-fanout /usr/local/bin/realtime-fanout
EXPOSE 4100
ENTRYPOINT ["/usr/local/bin/realtime-fanout"]
