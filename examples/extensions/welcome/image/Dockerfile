# The welcome image: sign-in for an SSH key that hasn't signed in. Glade's image builder adds its agent
# and Rex to it, as to any image; every session on a leaf made from it runs the CMD below.
#
#   pnpm --filter @glade/example-welcome image:build    # → glade-welcome:dev
FROM node:26-alpine

COPY welcome/ /opt/glade-welcome/
RUN echo '{ "type": "module" }' > /opt/glade-welcome/package.json

ENTRYPOINT []
CMD ["node", "/opt/glade-welcome/main.ts"]
