FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1
ENV RIMAG_WORKDIR=/work
ENV LD_LIBRARY_PATH=/usr/local/lib
ENV PATH=/opt/venv/bin:/usr/local/bin:${PATH}

# OpenMC 0.16.0 with periodic z-cones, from
# https://github.com/creeperdeking/openmc (branch periodic-zcone).
# The web-app geometry uses those cones when conical_pitch is not zero.
RUN apt-get update && apt-get install -y --no-install-recommends \
        python3 python3-venv python-is-python3 \
        git build-essential cmake ca-certificates \
        libhdf5-dev libpng-dev libpugixml-dev libfmt-dev \
    && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/venv \
    && pip install --upgrade pip setuptools wheel

WORKDIR /opt/openmc
RUN git clone --depth 1 --branch periodic-zcone https://github.com/creeperdeking/openmc.git . \
    && git fetch --depth 1 origin tag v0.16.0

# Land periodic z-cone jumps slightly inside the arrival halfspace so
# cell search does not lose the particle (weight-window splits hit this).
COPY docker/openmc-zcone-landing-nudge.patch /tmp/openmc-zcone-landing-nudge.patch
RUN git apply /tmp/openmc-zcone-landing-nudge.patch

# Bound the complex-cell boundary walk. A z-cone graze otherwise repeats a
# tiny step forever inside one particle event, and the generation never ends.
COPY docker/openmc-complex-region-hang.patch /tmp/openmc-complex-region-hang.patch
RUN git apply /tmp/openmc-complex-region-hang.patch

# Eigenvalue weight-window daughters are load-balanced across OpenMP threads.
# Without this, one long history keeps the other cores idle for the generation.
COPY docker/openmc-eigenvalue-shared-secondary.patch /tmp/openmc-eigenvalue-shared-secondary.patch
RUN git apply /tmp/openmc-eigenvalue-shared-secondary.patch

# Read <max_generation_tracks> from settings.xml each run. A secondary
# generation above that count is discarded. The number itself is a RIMAG
# setting, so changing it does not require another OpenMC build.
COPY docker/openmc-generation-track-cap.patch /tmp/openmc-generation-track-cap.patch
RUN git apply /tmp/openmc-generation-track-cap.patch

# Weight windows index cone layers in material-z. A lab-z mesh cannot
# separate a 0.02 cm sheet from the disc once the cone sweeps across a cell.
COPY docker/openmc-material-z-mesh.patch /tmp/openmc-material-z-mesh.patch
RUN git apply /tmp/openmc-material-z-mesh.patch

COPY docker/openmc-ww-split-diagnostics.patch /tmp/openmc-ww-split-diagnostics.patch
RUN git apply /tmp/openmc-ww-split-diagnostics.patch

# Recover split tracks born on a boundary and record their own source site
# if cell search still fails.
COPY docker/openmc-surface-split-restart.patch /tmp/openmc-surface-split-restart.patch
RUN git apply /tmp/openmc-surface-split-restart.patch

# Weighted fast-neutron flight sampling for the dedicated InGaAs dose run.
COPY docker/openmc-ddd-flight-bias.patch /tmp/openmc-ddd-flight-bias.patch
RUN git apply /tmp/openmc-ddd-flight-bias.patch

# Default is every core. Pass OPENMC_BUILD_JOBS to keep a live simulation's cores.
ARG OPENMC_BUILD_JOBS
RUN mkdir build && cd build \
    && cmake -DCMAKE_BUILD_TYPE=Release -DOPENMC_USE_MPI=OFF -DOPENMC_BUILD_TESTS=OFF \
             -DCMAKE_INSTALL_PREFIX=/usr/local .. \
    && make -j"${OPENMC_BUILD_JOBS:-$(nproc)}" \
    && make install

RUN pip install --no-cache-dir /opt/openmc

WORKDIR /opt/rimag

COPY requirements-rimag.txt /opt/rimag/requirements-rimag.txt
RUN python -m pip install --no-cache-dir -r /opt/rimag/requirements-rimag.txt

COPY . /opt/rimag

COPY docker/entrypoint.sh /usr/local/bin/rimag-entrypoint
RUN sed -i 's/\r$//' /usr/local/bin/rimag-entrypoint && chmod +x /usr/local/bin/rimag-entrypoint

ENTRYPOINT ["rimag-entrypoint"]

CMD ["python", "simulation_app_slice.py", "app_slice_run.json"]
