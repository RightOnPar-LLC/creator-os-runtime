#!/usr/bin/env python3
"""Apply the COMM-P2 proving-ground config to the FreeSWITCH install on
the house VM. Run on the VM after `make install`:
    python3 fs-configure-proving.py

What it does (all loopback-only, no external peers):
  - internal SIP profile: sip-ip + rtp-ip -> 127.0.0.1
  - external SIP profile: disabled (moved aside)
  - event socket: listen 127.0.0.1:8021, password generated fresh
  - directory user 1000: password generated fresh
  - dialplan default context: extension 1001 answers, sleeps 5s, hangs up
    (the proving leg; first match wins, inserted at the top)

Secrets are generated on the machine, written to mode-0600 files, and
never printed. FreeSWITCH conf lives on the VM only, never in the repo.
"""
import os
import re
import secrets
import stat
import sys

FS = "/usr/local/freeswitch"
CONF = os.path.join(FS, "etc", "freeswitch")
COMMS_DIR = "/home/meshtool/.config/comms"
ESL_PW_FILE = os.path.join(COMMS_DIR, "esl-password")


def edit(path, fn):
    with open(path) as f:
        text = f.read()
    new = fn(text)
    if new == text:
        print(f"unchanged: {path}")
        return
    with open(path, "w") as f:
        f.write(new)
    print(f"edited: {path}")


def set_param(text, name, value):
    # <param name="NAME" value="..."/>  -> value replaced
    pat = re.compile(
        r'(<param\s+name="' + re.escape(name) + r'"\s+value=")[^"]*(")',
    )
    new, n = pat.subn(lambda m: m.group(1) + value + m.group(2), text, count=1)
    if n == 0:
        raise SystemExit(f"param {name} not found")
    return new


def main():
    os.makedirs(COMMS_DIR, exist_ok=True)
    esl_pw = secrets.token_hex(16)
    user_pw = secrets.token_hex(16)
    with open(ESL_PW_FILE, "w") as f:
        f.write(esl_pw + "\n")
    os.chmod(ESL_PW_FILE, stat.S_IRUSR | stat.S_IWUSR)
    print(f"wrote ESL password file: {ESL_PW_FILE} (0600)")

    # 1. internal SIP profile -> loopback only
    edit(
        os.path.join(CONF, "sip_profiles", "internal.xml"),
        lambda t: set_param(set_param(t, "sip-ip", "127.0.0.1"), "rtp-ip", "127.0.0.1"),
    )

    # 2b. mod_signalwire is disabled in modules.conf; move its stock conf
    # 2. external SIP profile -> disabled, v4 AND v6 (external-ipv6.xml
    #    still binds [::1]:5080 if left on).
    for name in ("external.xml", "external-ipv6.xml"):
        ext = os.path.join(CONF, "sip_profiles", name)
        if os.path.exists(ext):
            os.rename(ext, ext + ".disabled")
            print(f"disabled: {ext}")

    # 2b. mod_signalwire is disabled in modules.conf; move its stock conf
    #     aside too, so no SignalWire reference remains in the live config.
    sw = os.path.join(CONF, "autoload_configs", "signalwire.conf.xml")
    if os.path.exists(sw):
        os.rename(sw, sw + ".disabled")
        print(f"disabled: {sw}")

    # 3. event socket -> loopback + fresh password
    edit(
        os.path.join(CONF, "autoload_configs", "event_socket.conf.xml"),
        lambda t: set_param(
            set_param(t, "listen-ip", "127.0.0.1"), "password", esl_pw
        ),
    )

    # 4. directory user 1000 -> fresh password (sipp authenticates as 1000)
    edit(
        os.path.join(CONF, "directory", "default", "1000.xml"),
        lambda t: set_param(t, "password", user_pw),
    )
    pw_file = os.path.join(COMMS_DIR, "sip-1000-password")
    with open(pw_file, "w") as f:
        f.write(user_pw + "\n")
    os.chmod(pw_file, stat.S_IRUSR | stat.S_IWUSR)
    print(f"wrote SIP user password file: {pw_file} (0600)")

    # 5. dialplan: proving extension 1001, first match in default context
    proving = """    <extension name="mesh-proving-1001">
      <condition field="destination_number" expression="^1001$">
        <action application="answer"/>
        <action application="sleep" data="5000"/>
        <action application="hangup"/>
      </condition>
    </extension>
"""
    def insert_dialplan(text):
        anchor = '<context name="default">'
        if "mesh-proving-1001" in text:
            return text
        idx = text.index(anchor) + len(anchor)
        return text[:idx] + "\n" + proving + text[idx:]

    edit(os.path.join(CONF, "dialplan", "default.xml"), insert_dialplan)
    # 6. domains ACL: allow loopback SIP clients (sipp on the house VM
    #    only). Without this the internal profile's apply-inbound-acl=domains
    #    rejects every INVITE from 127.0.0.1 before auth (proved live).
    acl = os.path.join(CONF, "autoload_configs", "acl.conf.xml")
    s = open(acl).read()
    old = '      <node type="allow" domain="$${domain}"/>'
    new = (old + "\n"
           '      <!-- proving ground: loopback SIP clients (sipp on the house VM only) -->\n'
           '      <node type="allow" cidr="127.0.0.0/8"/>')
    if "127.0.0.0/8" not in s:
        assert old in s, "domains ACL anchor not found"
        open(acl, "w").write(s.replace(old, new, 1))
    print("edited:", acl)

    print("done. Restart FreeSWITCH to apply.")


if __name__ == "__main__":
    main()
