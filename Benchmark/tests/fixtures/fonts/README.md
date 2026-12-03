A one-family copy of the Google Fonts collection, for the tests.

`apache/arimo/` holds Arimo's two variable font files as they are in
github.com/google/fonts (Apache License 2.0, by Steve Matteson for Google). The tests
serve this folder on a local port and point `BENCH_FONT_SOURCE` at it, so they fetch a
real variable font without the internet.
