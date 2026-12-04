import { Buffer } from "node:buffer";

// Linux x86-64 seccomp_data offsets and classic BPF opcodes.
const loadWord = 0x20;
const equal = 0x15;
const anyBits = 0x45;
const result = 0x06;
const errno = 0x00050000;
const namespaceFlags = 0x7e020000;

export function projectNamespaceFilter() {
  const instructions = [
    [loadWord, 0, 0, 4], // arch
    [equal, 1, 0, 0xc000003e], // AUDIT_ARCH_X86_64
    [result, 0, 0, 0x80000000], // kill unexpected architecture
    [loadWord, 0, 0, 0], // syscall number
    [anyBits, 0, 1, 0x40000000], // reject x32 ABI
    [result, 0, 0, errno | 38],
    [equal, 0, 1, 435], // clone3: ENOSYS allows ordinary clone fallback
    [result, 0, 0, errno | 38],
    [equal, 0, 1, 272], // unshare
    [result, 0, 0, errno | 1],
    [equal, 0, 1, 308], // setns
    [result, 0, 0, errno | 1],
    [equal, 0, 3, 56], // clone
    [loadWord, 0, 0, 16], // clone flags
    [anyBits, 0, 1, namespaceFlags],
    [result, 0, 0, errno | 1],
    [result, 0, 0, 0x7fff0000], // allow
  ];
  const filter = Buffer.alloc(instructions.length * 8);
  instructions.forEach(([code, yes, no, value], index) => {
    const offset = index * 8;
    filter.writeUInt16LE(code, offset);
    filter.writeUInt8(yes, offset + 2);
    filter.writeUInt8(no, offset + 3);
    filter.writeUInt32LE(value, offset + 4);
  });
  return filter;
}
