package live

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func BenchmarkGrepFallback(b *testing.B) {
	dir := b.TempDir()
	files := make([]grepFile, 192)
	for i := range files {
		name := fmt.Sprintf("code-%d.txt", i)
		files[i] = grepFile{filepath.Join(dir, name), name}
		if err := os.WriteFile(files[i].path, []byte(strings.Repeat("local variable\n", 2048)), 0600); err != nil {
			b.Fatal(err)
		}
	}
	pattern := regexp.MustCompile("unknownSymbol")
	b.Run("serial", func(b *testing.B) {
		for b.Loop() {
			for _, file := range files {
				scanMatches(file.path, file.display, pattern, 0)
			}
		}
	})
	b.Run("parallel", func(b *testing.B) {
		for b.Loop() {
			var total grepHits
			for i := 0; i < len(files); i += grepParallelism {
				scanBatch(b.Context(), files[i:min(len(files), i+grepParallelism)], pattern, 0, &total)
			}
		}
	})
}
