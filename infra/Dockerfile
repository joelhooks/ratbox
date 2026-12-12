FROM scratch
COPY --chmod=0555 weed /weed
WORKDIR /data
ENTRYPOINT ["/weed","-logtostderr=true","server","-ip=127.0.0.1","-ip.bind=127.0.0.1","-dir=/data","-s3","-s3.port=8333","-s3.ip.bind=0.0.0.0","-s3.config=/etc/ratbox/s3.json","-s3.autoCreateBucket=false","-s3.iam=false","-s3.port.iceberg=0","-s3.port.lance=0","-master.telemetry=false","-metricsPort=0","-debug=false","-volume.pprof=false","-master.volumeSizeLimitMB=8192","-volume.max=64","-volume.index=leveldb","-master.volumePreallocate=false"]
