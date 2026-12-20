# OpenSSH with its sftp-server for the release smoke tests, on the loopback of the machine running the dashboard.
# The host key and the key that may log in come from the dashboard at the start, so they stay the same across runs.
FROM alpine:3.24
RUN apk add --no-cache bash openssh-server openssh-sftp-server \
    && adduser -D -s /bin/bash test \
    && sed -i 's/^test:!/test:*/' /etc/shadow \
    && mkdir -p /home/test/.ssh /home/test/documents /home/test/pictures \
    && echo "nui-sftp release smoke test" > /home/test/readme.txt \
    && echo "lists in the remote file grid" > /home/test/documents/notes.txt \
    && chmod 700 /home/test/.ssh \
    && chown -R test:test /home/test
COPY sshd_config /etc/ssh/sshd_config
COPY start.sh /usr/local/sbin/start.sh
RUN chmod 755 /usr/local/sbin/start.sh
EXPOSE 22
CMD ["/usr/local/sbin/start.sh"]
