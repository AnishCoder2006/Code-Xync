# Sandbox image for untrusted C and C++ (the only compiled languages).
# Unlike the interpreted images, the program is a native binary, so C/C++ jobs get ONE extra
# mount from the worker: an exec-able tmpfs at /build (size-capped, nosuid) for the compiler
# output. Every other hardening flag is the same as all other languages (hardening.ts):
# read-only root, no network, uid 10001, all capabilities dropped, memory/CPU/pids limits.
FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends g++ libc6-dev \
  && rm -rf /var/lib/apt/lists/*
# Precompile <bits/stdc++.h> with the exact flags run-cpp uses: GCC then loads the .gch
# instead of parsing ~200 headers, which removes most of the compile time of a
# competitive-programming template.
RUN set -eux; \
  dir="/usr/include/$(gcc -print-multiarch)/c++/$(gcc -dumpversion)/bits"; \
  g++ -std=gnu++17 -O2 -x c++-header "$dir/stdc++.h" -o "$dir/stdc++.h.gch"; \
  ls -la "$dir/stdc++.h.gch"
COPY run-cpp run-c /usr/local/bin/
RUN chmod 0755 /usr/local/bin/run-cpp /usr/local/bin/run-c \
  && useradd --no-create-home --uid 10001 sandboxuser
USER sandboxuser
WORKDIR /tmp
ENTRYPOINT ["run-cpp"]
