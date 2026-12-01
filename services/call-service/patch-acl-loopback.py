#!/usr/bin/env python3
"""Patch the FreeSWITCH domains ACL to allow loopback SIP clients (proving ground only)."""
p = "/usr/local/freeswitch/etc/freeswitch/autoload_configs/acl.conf.xml"
s = open(p).read()
old = '      <node type="allow" domain="$${domain}"/>'
new = ('      <node type="allow" domain="$${domain}"/>\n'
       '      <!-- proving ground: loopback SIP clients (sipp on the house VM only) -->\n'
       '      <node type="allow" cidr="127.0.0.0/8"/>')
if "127.0.0.0/8" in s:
    print("acl already patched")
else:
    assert old in s, "anchor not found in acl.conf.xml"
    open(p, "w").write(s.replace(old, new, 1))
    print("acl patched")
