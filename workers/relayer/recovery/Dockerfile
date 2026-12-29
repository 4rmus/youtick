# Use a reviewed, digest-pinned Node 24 Linux image and public setup only.
ARG RUNTIME
FROM ${RUNTIME}
WORKDIR /viewer
ARG PROOF_PARAMETERS_SHA256
ARG PROOF_VERIFIER_SHA256
ENV PROOF_PARAMETERS_SHA256=${PROOF_PARAMETERS_SHA256} PROOF_VERIFIER_SHA256=${PROOF_VERIFIER_SHA256}
COPY --chmod=0555 prover ./out/prover
COPY --chmod=0444 parameters.bin ./out/parameters.bin
COPY --chmod=0444 server.mjs container.mjs ./
USER 65532:65532
EXPOSE 8080
CMD ["node", "server.mjs"]
