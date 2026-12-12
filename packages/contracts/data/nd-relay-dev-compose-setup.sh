docker compose up -d dev
docker compose exec -T dev sh -s < nd-relay-container-setup.sh
docker compose exec dev bash
