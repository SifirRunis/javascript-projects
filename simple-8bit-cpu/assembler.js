class SimpleAssembler {
    constructor() {
        // Opcode table: mnemonic -> 4-bit opcode
        this.opcodes = {
            HLT: 0x00, LDA: 0x01, STA: 0x02, LDB: 0x03,
            ADD: 0x04, SUB: 0x05, AND: 0x06, OR: 0x07,
            JMP: 0x08, JZ: 0x09, JC: 0x0a, INC: 0x0b,
            DEC: 0x0c, XCHG: 0x0d, OUT: 0x0e, CMP: 0x0f
        };

        // Allowed modes: 0=REG 1=DIR 2=IMM 3=IND ([B] only)
        this.modes = {
            HLT: [0], LDA: [0, 1, 2, 3], STA: [1, 3], LDB: [0, 1, 2, 3],
            ADD: [0, 1, 2, 3], SUB: [0, 1, 2, 3], AND: [0, 1, 2, 3], OR: [0, 1, 2, 3],
            JMP: [2], JZ: [2], JC: [2], INC: [0, 3], DEC: [0, 3],
            XCHG: [0], OUT: [0], CMP: [0, 1, 2, 3]
        };

        // Register name -> register code in instruction byte
        this.registerCodes = { A: 0, B: 1 };

        // Jump operands are encoded as IMM addresses, not labels-as-DIR
        this.jumpOps = new Set(['JMP', 'JZ', 'JC']);
    }

    isRegister(arg) {
        return arg in this.registerCodes;
    }

    // Accepts decimal, 0x hex, $ hex, optionally prefixed with #
    isNumber(str) {
        const s = str.startsWith('#') ? str.substring(1) : str;
        return /^(\d+|0x[0-9A-F]+|\$[0-9A-F]+)$/i.test(s);
    }

    /**
     * Two-pass assembly:
     *   Pass 1: resolve label addresses (instruction lengths known up front)
     *   Pass 2: emit code; forward label refs are patched after the pass
     */
    assemble(source) {
        const lines = source.split('\n');
        const program = [];
        const symbols = {};
        const patchList = [];    // { addr, label } — forward refs to patch

        // Pass 1: labels + addresses
        let addr = 0;
        for (const raw of lines) {
            const line = raw.split(';')[0].trim();
            if (!line) continue;
            if (line.endsWith(':')) {
                symbols[line.slice(0, -1).trim().toUpperCase()] = addr;
                continue;
            }
            addr += this.getInstructionLength(line.split(/\s+/).filter(p => p));
        }

        // Pass 2: emit
        addr = 0;
        for (const raw of lines) {
            const line = raw.split(';')[0].trim();
            if (!line || line.endsWith(':')) continue;

            const parts = line.split(/\s+/).filter(p => p);
            const mnemonic = parts[0].toUpperCase();
            const op = this.opcodes[mnemonic];
            if (op === undefined) throw new Error(`Unknown mnemonic: ${mnemonic}`);

            if (parts.length === 1) {
                if (this.modes[mnemonic] && !this.modes[mnemonic].includes(0)) {
                    throw new Error(`${mnemonic} requires an operand`);
                }
                program.push(op << 4);
                addr++;
                continue;
            }

            const arg = parts[1].toUpperCase();
            const isJump = this.jumpOps.has(mnemonic);
            const isLabel = !this.isRegister(arg) && arg !== '[B]' &&
                            !arg.startsWith('#') && !this.isNumber(arg);

            if (isJump) {
                program.push((op << 4) | (2 << 2));
                if (arg in symbols) {
                    program.push(symbols[arg] & 0xff);
                } else if (this.isNumber(arg)) {
                    program.push(this.parseValue(arg, addr, symbols) & 0xff);
                } else {
                    patchList.push({ addr: program.length, label: arg });
                    program.push(0);
                }
                addr += 2;
                continue;
            }

            if (isLabel && !(arg in symbols)) {
                if (!this.modes[mnemonic].includes(1)) {
                    throw new Error(`${mnemonic} does not support DIR mode (label "${arg}")`);
                }
                // Operand byte sits at program.length + 1 (after the opcode/mode byte)
                patchList.push({ addr: program.length + 1, label: arg });
                program.push((op << 4) | (1 << 2), 0);
                addr += 2;
                continue;
            }

            const bytes = this.encodeInstruction(op, arg, symbols, addr, mnemonic);
            program.push(...bytes);
            addr += bytes.length;
        }

        // Resolve forward references now that all labels are known
        for (const patch of patchList) {
            if (!(patch.label in symbols)) {
                throw new Error(`Undefined label: ${patch.label}`);
            }
            program[patch.addr] = symbols[patch.label] & 0xff;
        }
        return program;
    }

    // 1 byte for no-operand / register / [B]; 2 bytes otherwise
    getInstructionLength(parts) {
        if (parts.length === 1) return 1;
        const arg = parts[1].toUpperCase();
        return (arg === 'A' || arg === 'B' || arg === '[B]') ? 1 : 2;
    }

    /**
     * Instruction byte format: [opcode(4) | mode(2) | reg(2)]
     * Two-byte instructions append the immediate/direct operand.
     */
    encodeInstruction(opcode, arg, symbols, currentAddr, mnemonic) {
        let mode, operand = 0, bytes;

        if (arg in this.registerCodes) {
            mode = 0;
            bytes = [(opcode << 4) | (mode << 2) | this.registerCodes[arg]];
        } else if (arg === '[B]') {
            mode = 3;
            bytes = [(opcode << 4) | (mode << 2)];
        } else if (arg.startsWith('#')) {
            mode = 2;
            operand = this.parseValue(arg.substring(1), currentAddr, symbols);
            bytes = [(opcode << 4) | (mode << 2), operand];
        } else {
            mode = 1;
            operand = this.parseValue(arg, currentAddr, symbols);
            bytes = [(opcode << 4) | (mode << 2), operand];
        }

        const allowed = this.modes[mnemonic];
        if (allowed && !allowed.includes(mode)) {
            const names = ['REG', 'DIR', 'IMM', 'IND'];
            throw new Error(
                `${mnemonic} does not support mode ${names[mode]} (arg="${arg}") @0x${currentAddr.toString(16)}`
            );
        }
        return bytes;
    }

    // Resolves labels and decimal/0x/$ literals; result truncated to 8 bits
    parseValue(str, currentAddr, symbols) {
        str = str.trim().toUpperCase();
        if (str in symbols) return symbols[str];

        let value;
        if (str.startsWith('$'))        value = parseInt(str.substring(1), 16);
        else if (str.startsWith('0X'))  value = parseInt(str.substring(2), 16);
        else                            value = parseInt(str, 10);

        if (isNaN(value)) {
            throw new Error(`Invalid number or undefined label: "${str}" at address ${currentAddr.toString(16)}`);
        }
        return value & 0xff;
    }
}

if (typeof window !== 'undefined') {
    window.SimpleAssembler = SimpleAssembler;
}