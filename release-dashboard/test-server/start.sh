#!/bin/sh
# Host key and authorized key from the environment, then sshd in the foreground with its log on stderr.
if [ -z "$HOST_KEY" ] || [ -z "$AUTHORIZED_KEY" ]; then
    echo "HOST_KEY and AUTHORIZED_KEY are required" >&2
    exit 1
fi
printf '%s\n' "$HOST_KEY" > /etc/ssh/ssh_host_ed25519_key
chmod 600 /etc/ssh/ssh_host_ed25519_key
printf '%s\n' "$AUTHORIZED_KEY" > /home/test/.ssh/authorized_keys
chmod 600 /home/test/.ssh/authorized_keys
chown test:test /home/test/.ssh/authorized_keys
exec /usr/sbin/sshd -D -e
