package main

import (
	"crypto/sha256"
	"fmt"
	"github.com/consensys/gnark/frontend"
	"github.com/consensys/gnark/frontend/cs/r1cs"
	"github.com/consensys/gnark/std/math/uints"
	"testing"
)

type digestTest struct {
	Data     []frontend.Variable
	Expected [32]frontend.Variable
}

func (c *digestTest) Define(api frontend.API) error {
	d, e := newBitDigest(api)
	if e != nil {
		return e
	}
	for _, v := range c.Data {
		d.Write([]uints.U8{d.u.ValueOf(v)})
	}
	for i, b := range d.Sum() {
		api.AssertIsEqual(d.u.Value(b), c.Expected[i])
	}
	return nil
}
func TestDigestCompatibility(t *testing.T) {
	for _, n := range []int{0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 127, 128, 145, 255, 374, 431, 512} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			msg := make([]byte, n)
			c := &digestTest{Data: make([]frontend.Variable, n)}
			cs, e := frontend.Compile(field, r1cs.NewBuilder, c)
			if e != nil {
				t.Fatal("compile")
			}
			for i := range msg {
				msg[i] = byte((i*197 + 23) % 256)
				c.Data[i] = msg[i]
			}
			ref := sha256.Sum256(msg)
			for i, b := range ref {
				c.Expected[i] = b
			}
			for j := 0; j <= 1; j++ {
				c.Expected[11] = ref[11] ^ byte(j)
				w, e := frontend.NewWitness(c, field)
				if e != nil {
					t.Fatal("witness")
				}
				_, e = cs.Solve(w)
				if (e == nil) != (j == 0) {
					t.Fatal("unexpected digest equality")
				}
			}
		})
	}
}
