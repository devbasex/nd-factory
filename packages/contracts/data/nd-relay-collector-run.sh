docker volume create nd-relay
docker run -d --name nd-relay-collector --restart unless-stopped --network none \
  -v nd-relay:/nd-relay node:24-alpine \
  sh -c 'chmod 1777 /nd-relay && mkdir -p /opt/nd-runtime && exec sleep infinity'
