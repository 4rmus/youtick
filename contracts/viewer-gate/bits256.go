package main

// LOCAL_TEST. Standard SHA-256 as 32-bit words of boolean constraints.
// Same SHA-256, message, padding, rounds and outputs; no external hash input.
import (
	"encoding/binary"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/std/math/uints"
)

type bitDigest struct {
	api frontend.API
	u   *uints.Bytes
	msg []uints.U8
}

func newBitDigest(api frontend.API) (*bitDigest, error) {
	u, err := uints.NewBytes(api)
	return &bitDigest{api, u, nil}, err
}
func (d *bitDigest) Write(in []uints.U8) { d.msg = append(d.msg, in...) }

type word [32]frontend.Variable

func constWord(v uint32) (r word) {
	for i := range r {
		r[i] = (v >> i) & 1
	}
	return
}
func (d *bitDigest) Sum() []uints.U8 {
	a := d.api
	// SHA-256, FIPS 180-4 sections 4.1.2, 4.2.2, 5.1.1 and 6.2.
	sigma := func(x word, k, l, m int, shift bool) (r word) {
		for i := range r {
			v := a.Xor(x[(i+k)%32], x[(i+l)%32])
			if !shift || i+m < 32 {
				v = a.Xor(v, x[(i+m)%32])
			}
			r[i] = v
		}
		return
	}
	pack := func(x word) frontend.Variable { return a.FromBinary(x[:]...) }
	// A selection of two bits using a bit as selector already returns a bit.
	packSelection := func(x word) frontend.Variable {
		var v frontend.Variable = 0
		for j := 31; j >= 0; j-- {
			v = a.Add(a.Mul(v, 2), x[j])
		}
		return v
	}
	// Each term is a 32-bit word, with no more than seven terms per sum.
	low := func(v frontend.Variable) (r word) { copy(r[:], a.ToBinary(v, 35)[:32]); return }
	state := [8]word{}
	for i, v := range shaInit {
		state[i] = constWord(v)
	}
	in := append([]uints.U8{}, d.msg...)
	in = append(in, uints.NewU8(128))
	for len(in)%64 != 56 {
		in = append(in, uints.NewU8(0))
	}
	in = append(in, uints.NewU8Array(binary.BigEndian.AppendUint64(nil, uint64(len(d.msg))*8))...)
	for off := 0; off < len(in); off += 64 {
		var w [64]word
		for i := 0; i < 16; i++ {
			for j := 0; j < 4; j++ {
				copy(w[i][j*8:], d.u.ToBits(in[off+4*i+3-j]))
			}
		}
		for i := 16; i < 64; i++ {
			s0 := sigma(w[i-15], 7, 18, 3, true)
			s1 := sigma(w[i-2], 17, 19, 10, true)
			w[i] = low(a.Add(pack(w[i-16]), pack(s0), pack(w[i-7]), pack(s1)))
		}
		v := state
		for i, k := range shaRound {
			big0 := sigma(v[0], 2, 13, 22, false)
			big1 := sigma(v[4], 6, 11, 25, false)
			var ch, maj word
			for j := range ch {
				ch[j] = a.Select(v[4][j], v[5][j], v[6][j])
				maj[j] = a.Select(a.Xor(v[0][j], v[1][j]), v[2][j], v[0][j])
			}
			t1 := a.Add(pack(v[7]), pack(big1), packSelection(ch), k, pack(w[i]))
			t2 := a.Add(pack(big0), packSelection(maj))
			v = [8]word{low(a.Add(t1, t2)), v[0], v[1], v[2], low(a.Add(pack(v[3]), t1)), v[4], v[5], v[6]}
		}
		for i := range state {
			state[i] = low(a.Add(pack(state[i]), pack(v[i])))
		}
	}
	out := make([]uints.U8, 0, 32)
	for _, s := range state {
		for j := 3; j >= 0; j-- {
			out = append(out, d.u.FromBits(s[8*j:8*j+8]...))
		}
	}
	return out
}

var shaInit = [...]uint32{0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19}
var shaRound = [...]uint32{0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2}
