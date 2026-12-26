# Cost baseline: measurements

Node.js v24.18.0, Intel(R) Xeon(R) E-2288G CPU @ 3.70GHz, 16 threads, Linux 6.18.37.
Started 2026-12-26T20:08:22.188Z. Client, server and relay shared this one host;
every network delay is simulated.

Failed measurements: 0.

## SQLite, 256-byte documents: thousand instructions per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 133 | 128 | 170 | 262 | 363 | 920 |
| `unique-create` | 191 | 230 | – | 1,314 | 455 | 1,748 |
| `node-update` | 73.7 | 108 | 112 | 468 | 391 | 1,007 |
| `node-cas` | 52.1 | 127 | – | 3,574 | 407 | 3,956 |
| `node-delete` | 90.2 | 175 | 117 | 1,018 | 481 | 1,565 |
| `edge-create` | 171 | 201 | 228 | 347 | 505 | 1,115 |
| `edge-delete` | 139 | 172 | 167 | 451 | 576 | 1,133 |
| `point-read` | 24.3 | 26.1 | 57 | 79.7 | – | – |
| `endpoint-read` | 140 | 186 | 267 | 338 | – | – |
| `tx-empty` | 15.2 | 16.1 | 96.1 | 227 | 16.1 | 344 |
| `tx-create-1` | 148 | 141 | 299 | 600 | 359 | 1,080 |
| `tx-create-10` | 1,237 | 1,045 | 1,669 | 3,266 | 1,937 | 4,864 |
| `batch-1` | 150 | 134 | 297 | 647 | 361 | 1,146 |
| `batch-10` | 1,061 | 712 | 1,782 | 2,801 | 1,628 | 4,372 |
| `batch-100` | 10,134 | 6,351 | 16,986 | 23,029 | 13,035 | 52,216 |
| `batch-1000` | 107,622 | 90,314 | 155,324 | 227,433 | 192,574 | 498,557 |

## SQLite, 256-byte documents: microseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 31.9 | 26.1 | 47.8 | 90.6 | 84.6 | 420 |
| `unique-create` | 60.2 | 51.3 | – | 417 | 118 | 671 |
| `node-update` | 21.5 | 29.5 | 46.5 | 201 | 83.8 | 465 |
| `node-cas` | 10.7 | 29.1 | – | 971 | 104 | 1,152 |
| `node-delete` | 20.6 | 30.4 | 28.7 | 285 | 149 | 629 |
| `edge-create` | 42.4 | 43.3 | 59.5 | 118 | 124 | 530 |
| `edge-delete` | 42.2 | 56.4 | 48.1 | 178 | 154 | 555 |
| `point-read` | 4.4 | 4.75 | 14.2 | 23.3 | – | – |
| `endpoint-read` | 21.1 | 22.3 | 47.2 | 74 | – | – |
| `tx-empty` | 2.91 | 2.68 | 29.3 | 104 | 3.17 | 125 |
| `tx-create-1` | 38.8 | 34.7 | 102 | 256 | 106 | 548 |
| `tx-create-10` | 279 | 214 | 481 | 1,363 | 441 | 2,065 |
| `batch-1` | 36.9 | 28 | 74.5 | 257 | 90.7 | 618 |
| `batch-10` | 190 | 203 | 320 | 824 | 355 | 1,263 |
| `batch-100` | 1,844 | 943 | 2,214 | 3,937 | 2,568 | 8,726 |
| `batch-1000` | 17,050 | 22,582 | 19,343 | 37,904 | 38,362 | 95,580 |

## SQLite, 256-byte documents: allocated bytes per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 2,477 | 1,036 | 8,461 | 24,546 | 1,824 | 87,747 |
| `unique-create` | 2,927 | 1,656 | – | 139,975 | 2,097 | 174,341 |
| `node-update` | 2,315 | 2,049 | 7,916 | 60,632 | 2,576 | 99,547 |
| `node-cas` | 851 | 1,376 | – | 417,714 | 1,904 | 424,778 |
| `node-delete` | 725 | 2,216 | 5,449 | 98,084 | 2,897 | 138,812 |
| `edge-create` | 1,460 | 932 | 10,100 | 28,362 | 1,720 | 92,933 |
| `edge-delete` | 693 | 1,360 | 6,233 | 45,356 | 2,488 | 89,414 |
| `point-read` | 1,075 | 1,020 | 5,867 | 8,469 | – | – |
| `endpoint-read` | 5,438 | 5,325 | 15,940 | 20,593 | – | – |
| `tx-empty` | 1,111 | 576 | 12,206 | 33,666 | 576 | 52,918 |
| `tx-create-1` | 3,571 | 1,256 | 24,117 | 73,678 | 1,824 | 116,725 |
| `tx-create-10` | 26,105 | 7,809 | 64,924 | 324,519 | 8,381 | 417,750 |
| `batch-1` | 3,023 | 1,385 | 24,477 | 84,763 | 1,824 | 125,398 |
| `batch-10` | 12,878 | 7,140 | 123,290 | 277,615 | 7,585 | 328,369 |
| `batch-100` | 109,128 | 62,340 | 1,252,562 | 2,179,558 | 62,822 | 5,977,056 |
| `batch-1000` | 1,059,806 | 608,760 | 11,499,560 | 18,827,916 | 610,198 | 56,249,704 |

## SQLite, 4096-byte documents: thousand instructions per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 253 | 211 | 292 | 420 | 511 | 1,142 |
| `unique-create` | 311 | 309 | – | 1,456 | 611 | 1,969 |
| `node-update` | 203 | 261 | 242 | 767 | 628 | 1,383 |
| `node-cas` | 86.9 | 175 | – | 3,729 | 544 | 4,218 |
| `node-delete` | 102 | 201 | 129 | 1,005 | 602 | 1,684 |
| `edge-create` | 171 | 202 | 227 | 348 | 507 | 1,114 |
| `edge-delete` | 138 | 178 | 165 | 448 | 577 | 1,137 |
| `point-read` | 30.6 | 32.3 | 63.3 | 112 | – | – |
| `endpoint-read` | 140 | 186 | 267 | 338 | – | – |
| `tx-empty` | 15.3 | 16.1 | 96.1 | 227 | 16.2 | 344 |
| `tx-create-1` | 268 | 224 | 420 | 755 | 512 | 1,300 |
| `tx-create-10` | 2,479 | 1,852 | 2,910 | 4,790 | 3,426 | 7,047 |
| `batch-1` | 271 | 211 | 417 | 846 | 511 | 1,405 |
| `batch-10` | 1,885 | 1,527 | 3,038 | 4,861 | 3,136 | 7,003 |
| `batch-100` | 17,982 | 14,287 | 29,583 | 42,484 | 27,636 | 77,548 |
| `batch-1000` | 183,674 | 170,121 | 281,524 | 422,304 | 340,021 | 761,299 |

## SQLite, 4096-byte documents: microseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 44.7 | 42.8 | 66.8 | 106 | 123 | 472 |
| `unique-create` | 61.8 | 96.8 | – | 440 | 149 | 693 |
| `node-update` | 50.9 | 48.9 | 49.6 | 221 | 127 | 654 |
| `node-cas` | 19.9 | 40.5 | – | 887 | 121 | 1,257 |
| `node-delete` | 28.5 | 66.5 | 36.7 | 305 | 144 | 709 |
| `edge-create` | 54.9 | 47.5 | 75.4 | 109 | 135 | 546 |
| `edge-delete` | 30.3 | 37.5 | 57.5 | 163 | 146 | 525 |
| `point-read` | 7.4 | 5.98 | 15.8 | 33.1 | – | – |
| `endpoint-read` | 31.8 | 22.5 | 58 | 61.5 | – | – |
| `tx-empty` | 2.34 | 4.17 | 33.2 | 78.6 | 3.01 | 133 |
| `tx-create-1` | 50.7 | 50.8 | 152 | 278 | 114 | 655 |
| `tx-create-10` | 508 | 422 | 920 | 1,656 | 869 | 2,466 |
| `batch-1` | 52.8 | 47.2 | 93.9 | 291 | 123 | 611 |
| `batch-10` | 303 | 244 | 521 | 1,031 | 552 | 1,761 |
| `batch-100` | 2,565 | 2,178 | 4,105 | 6,813 | 4,640 | 15,256 |
| `batch-1000` | 27,238 | 29,953 | 41,313 | 66,383 | 49,491 | 116,537 |

## SQLite, 4096-byte documents: allocated bytes per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 14,327 | 4,893 | 20,301 | 40,543 | 5,717 | 103,550 |
| `unique-create` | 14,868 | 5,510 | – | 155,776 | 5,977 | 190,057 |
| `node-update` | 14,171 | 9,770 | 19,777 | 87,961 | 10,318 | 126,585 |
| `node-cas` | 851 | 5,284 | – | 433,145 | 5,751 | 434,477 |
| `node-delete` | 725 | 9,930 | 5,449 | 107,479 | 14,600 | 150,515 |
| `edge-create` | 1,460 | 932 | 10,093 | 28,374 | 1,720 | 92,923 |
| `edge-delete` | 693 | 1,360 | 6,238 | 45,372 | 2,488 | 89,425 |
| `point-read` | 4,948 | 4,888 | 9,787 | 16,207 | – | – |
| `endpoint-read` | 5,438 | 5,325 | 15,888 | 20,528 | – | – |
| `tx-empty` | 1,111 | 576 | 12,206 | 33,666 | 576 | 52,918 |
| `tx-create-1` | 15,460 | 5,109 | 35,971 | 89,468 | 5,717 | 132,395 |
| `tx-create-10` | 145,484 | 46,524 | 183,608 | 481,870 | 47,087 | 574,027 |
| `batch-1` | 14,870 | 5,286 | 36,332 | 104,276 | 5,717 | 145,073 |
| `batch-10` | 59,843 | 45,745 | 255,670 | 462,973 | 46,280 | 524,442 |
| `batch-100` | 504,056 | 450,320 | 2,438,090 | 4,140,350 | 450,444 | 7,812,688 |
| `batch-1000` | 4,941,404 | 4,461,166 | 23,279,406 | 38,412,358 | 4,463,774 | – |

## SQLite, 65536-byte documents: thousand instructions per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 1,976 | 1,321 | 2,028 | 2,627 | 2,611 | 4,475 |
| `unique-create` | 2,032 | 1,400 | – | 3,884 | 2,702 | 5,532 |
| `node-update` | 1,923 | 2,469 | 1,976 | 5,376 | 4,004 | 7,246 |
| `node-cas` | 479 | 688 | – | 6,528 | 2,174 | 8,457 |
| `node-delete` | 158 | 385 | 194 | 1,417 | 2,031 | 3,427 |
| `edge-create` | 161 | 192 | 238 | 405 | 482 | 1,315 |
| `edge-delete` | 122 | 162 | 162 | 546 | 525 | 1,279 |
| `point-read` | 98.2 | 116 | 140 | 610 | – | – |
| `endpoint-read` | 152 | 188 | 365 | 449 | – | – |
| `tx-empty` | 18.4 | 17.3 | 135 | 312 | 17.4 | 466 |
| `tx-create-1` | 1,995 | 1,340 | 2,209 | 3,094 | 2,614 | 4,706 |
| `tx-create-10` | 19,637 | 12,793 | 20,226 | 26,793 | 24,311 | 39,349 |
| `batch-1` | 1,998 | 1,306 | 2,191 | 3,789 | 2,612 | 5,437 |
| `batch-10` | 13,390 | 12,900 | 20,924 | 33,198 | 24,466 | 45,582 |
| `batch-100` | 127,842 | 128,583 | 206,764 | 323,555 | 243,436 | 459,625 |

## SQLite, 65536-byte documents: microseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 230 | 201 | 273 | 392 | 339 | 977 |
| `unique-create` | 269 | 205 | – | 834 | 346 | 1,242 |
| `node-update` | 293 | 351 | 312 | 853 | 528 | 1,597 |
| `node-cas` | 93.3 | 148 | – | 1,381 | 416 | 1,991 |
| `node-delete` | 64.2 | 134 | 87.4 | 658 | 385 | 1,208 |
| `edge-create` | 45 | 49.7 | 71.7 | 159 | 118 | 651 |
| `edge-delete` | 37.9 | 33.4 | 55.6 | 259 | 130 | 579 |
| `point-read` | 34.6 | 39.3 | 43.7 | 115 | – | – |
| `endpoint-read` | 32.9 | 40.4 | 71.4 | 99.4 | – | – |
| `tx-empty` | 4.97 | 4.65 | 51.4 | 106 | 4.27 | 182 |
| `tx-create-1` | 353 | 276 | 391 | 711 | 328 | 1,330 |
| `tx-create-10` | 2,385 | 1,717 | 2,912 | 4,207 | 3,193 | 6,516 |
| `batch-1` | 284 | 178 | 446 | 783 | 331 | 1,140 |
| `batch-10` | 1,478 | 1,751 | 2,555 | 4,349 | 3,285 | 6,203 |
| `batch-100` | 14,702 | 20,168 | 28,951 | 44,576 | 34,671 | 61,468 |

## SQLite, 65536-byte documents: allocated bytes per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 255,883 | 84,461 | 256,449 | 347,422 | 84,921 | 402,598 |
| `unique-create` | 256,324 | 84,905 | – | 511,369 | 84,946 | 514,897 |
| `node-update` | 255,881 | 170,615 | 256,390 | 615,863 | 170,658 | 664,503 |
| `node-cas` | 1,161 | 84,878 | – | 800,042 | 84,930 | 778,506 |
| `node-delete` | 1,017 | 170,642 | 6,321 | 259,582 | 256,417 | 392,252 |
| `edge-create` | 1,821 | 1,227 | 10,945 | 30,921 | 2,415 | 102,101 |
| `edge-delete` | 985 | 2,064 | 7,590 | 47,823 | 3,201 | 96,682 |
| `point-read` | 84,454 | 84,461 | 84,658 | 170,697 | – | – |
| `endpoint-read` | 5,743 | 5,617 | 16,740 | 25,671 | – | – |
| `tx-empty` | 1,790 | 1,260 | 13,566 | 36,030 | 1,266 | 57,669 |
| `tx-create-1` | 256,319 | 84,884 | 257,114 | 399,763 | 84,926 | 402,937 |
| `tx-create-10` | 2,602,300 | 865,668 | 2,607,230 | 3,563,948 | 865,802 | 3,645,260 |
| `batch-1` | 256,310 | 84,879 | 258,837 | 442,078 | 84,920 | 526,601 |
| `batch-10` | 1,030,646 | 865,662 | 2,637,756 | 4,491,866 | 865,786 | 4,510,064 |
| `batch-100` | 8,893,554 | 8,729,500 | 27,002,604 | 44,981,832 | 8,729,596 | 48,749,758 |

## SQLite, first operation of a process: microseconds

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 241 | – | 655 | 2,813 | – | 4,926 |
| `unique-create` | 389 | – | – | 6,659 | – | 10,019 |
| `node-update` | 359 | – | 1,157 | 6,302 | – | 10,380 |
| `node-cas` | 182 | – | – | 16,588 | – | 23,246 |
| `node-delete` | 246 | – | 685 | 6,684 | – | 29,849 |
| `edge-create` | 346 | – | 1,025 | 4,248 | – | 7,382 |
| `edge-delete` | 256 | – | 897 | 4,175 | – | 22,864 |
| `point-read` | 130 | – | 334 | 881 | – | – |
| `endpoint-read` | 318 | – | 1,588 | 1,949 | – | – |
| `tx-empty` | 202 | – | 690 | 4,652 | – | 4,898 |
| `tx-create-1` | 339 | – | 1,275 | 8,193 | – | 9,976 |
| `tx-create-10` | 737 | – | 1,896 | 10,739 | – | 15,196 |
| `batch-1` | 402 | – | 541 | 2,695 | – | 3,409 |
| `batch-10` | 703 | – | 872 | 2,694 | – | 4,605 |
| `batch-100` | 1,893 | – | 3,007 | 6,269 | – | 12,340 |
| `batch-1000` | 17,962 | – | 40,681 | 50,507 | – | 182,627 |

## PostgreSQL, 256-byte documents: p50 milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.4 | 0.37 | 0.48 | 0.55 | 2.26 | 3.94 |
| `unique-create` | 0.42 | 0.61 | – | 1.3 | 3.01 | 5.07 |
| `node-update` | 0.35 | 0.66 | 0.4 | 1.11 | 2.64 | 4.18 |
| `node-cas` | 0.26 | 1.3 | – | 2.82 | 2.54 | 4.81 |
| `node-delete` | 0.35 | 1.13 | 0.35 | 2.01 | 3.76 | 5.66 |
| `edge-create` | 0.44 | 0.46 | 0.46 | 0.65 | 2.57 | 4.06 |
| `edge-delete` | 0.36 | 0.68 | 0.4 | 1.05 | 3.19 | 4.7 |
| `point-read` | 0.23 | 0.21 | 0.31 | 0.28 | – | – |
| `endpoint-read` | 0.39 | 0.32 | 0.47 | 0.49 | – | – |
| `tx-empty` | 0.23 | 0.23 | 0.51 | 0.63 | 0.25 | 0.63 |
| `tx-create-1` | 0.7 | 0.83 | 0.99 | 1.61 | 2.3 | 4.02 |
| `tx-create-10` | 3.53 | 3.76 | 4.63 | 6.04 | 5.94 | 10.7 |
| `batch-1` | 0.44 | 0.41 | 0.5 | 0.73 | 2.14 | 3.48 |
| `batch-10` | 0.73 | 0.69 | 0.91 | 1.5 | 3.11 | 5.51 |
| `batch-100` | 3.69 | 3.18 | 4.97 | 9.45 | 9.84 | 24.2 |
| `batch-1000` | 28.7 | 108 | 45.3 | 156 | 288 | 388 |

## PostgreSQL, 256-byte documents: p99 milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.78 | 0.67 | 0.83 | 0.93 | 3.14 | 5.67 |
| `unique-create` | 0.68 | 0.92 | – | 2.38 | 4.25 | 7.75 |
| `node-update` | 0.57 | 0.96 | 0.61 | 1.61 | 3.4 | 5.9 |
| `node-cas` | 0.46 | 1.87 | – | 4.37 | 3.62 | 8 |
| `node-delete` | 0.63 | 1.84 | 0.6 | 3.19 | 5.09 | 7.45 |
| `edge-create` | 0.72 | 0.72 | 0.81 | 1.08 | 3.36 | 5.42 |
| `edge-delete` | 0.68 | 1.05 | 0.74 | 1.64 | 4.57 | 6.21 |
| `point-read` | 0.44 | 0.43 | 0.48 | 0.49 | – | – |
| `endpoint-read` | 0.59 | 0.55 | 0.75 | 0.83 | – | – |
| `tx-empty` | 0.51 | 0.54 | 0.98 | 1.17 | 0.62 | 1.08 |
| `tx-create-1` | 1.19 | 1.37 | 1.64 | 2.66 | 3.06 | 5.4 |
| `tx-create-10` | 6.7 | 5.31 | 6.44 | 10.6 | 8.66 | 15.4 |
| `batch-1` | 0.82 | 0.83 | 0.75 | 1.14 | 2.99 | 4.76 |
| `batch-10` | 1.15 | 1.22 | 1.49 | 2.73 | 4.63 | 8.09 |
| `batch-100` | 5.32 | 4.46 | 7.21 | 15.3 | 15.5 | 36.9 |
| `batch-1000` | 34.2 | 141 | 56.8 | 187 | 327 | 425 |

## PostgreSQL, 256-byte documents: sequential exchanges per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 1 | 1 | 1 | 1 | 5 | 5 |
| `unique-create` | 1 | 1 | – | 1 | 5 | 5 |
| `node-update` | 1 | 2 | 1 | 2 | 6 | 6 |
| `node-cas` | 1 | 4 | – | 4 | 5 | 5 |
| `node-delete` | 1 | 5 | 1 | 5 | 9 | 9 |
| `edge-create` | 1 | 1 | 1 | 1 | 5 | 5 |
| `edge-delete` | 1 | 2 | 1 | 2 | 7 | 7 |
| `point-read` | 1 | 1 | 1 | 1 | – | – |
| `endpoint-read` | 1 | 1 | 1 | 1 | – | – |
| `tx-empty` | 2 | 2 | 2 | 2 | 2 | 2 |
| `tx-create-1` | 3 | 3 | 3 | 3 | 5 | 5 |
| `tx-create-10` | 12 | 12 | 12 | 12 | 17 | 17 |
| `batch-1` | 1 | 1 | 1 | 1 | 5 | 5 |
| `batch-10` | 1 | 1 | 1 | 1 | 7 | 7 |
| `batch-100` | 1 | 1 | 1 | 1 | 7 | 7 |
| `batch-1000` | 1 | 19 | 1 | 19 | 25 | 25 |

## PostgreSQL, 256-byte documents: bytes sent per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 372 | 457 | 435 | 457 | 5,145 | 5,145 |
| `unique-create` | 399 | 551 | – | 551 | 11,458 | 11,458 |
| `node-update` | 350 | 1,437 | 363 | 1,437 | 5,771 | 5,771 |
| `node-cas` | 108 | 3,094 | – | 3,094 | 7,233 | 7,233 |
| `node-delete` | 93 | 524 | 106 | 524 | 6,144 | 6,144 |
| `edge-create` | 137 | 314 | 233 | 314 | 5,390 | 5,390 |
| `edge-delete` | 91 | 233 | 95 | 233 | 4,936 | 4,936 |
| `point-read` | 55 | 71 | 71 | 71 | – | – |
| `endpoint-read` | 56 | 143 | 83 | 143 | – | – |
| `tx-empty` | 23 | 23 | 23 | 23 | 23 | 23 |
| `tx-create-1` | 395 | 1,015 | 690 | 1,015 | 5,145 | 5,145 |
| `tx-create-10` | 3,743 | 7,063 | 6,693 | 7,063 | 15,804 | 15,804 |
| `batch-1` | 383 | 464 | 435 | 464 | 5,121 | 5,121 |
| `batch-10` | 2,993 | 4,118 | 3,981 | 4,118 | 13,442 | 13,442 |
| `batch-100` | 29,093 | 40,658 | 39,441 | 40,658 | 109,557 | 109,557 |
| `batch-1000` | 290,093 | 407,180 | 394,041 | 407,180 | 1,090,785 | 1,090,785 |

## PostgreSQL, 256-byte documents: client CPU milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.18 | 0.13 | 0.23 | 0.3 | 0.42 | 2.23 |
| `unique-create` | 0.16 | 0.14 | – | 0.94 | 0.57 | 2.9 |
| `node-update` | 0.15 | 0.21 | 0.2 | 0.74 | 0.53 | 2.28 |
| `node-cas` | 0.09 | 0.29 | – | 1.91 | 0.44 | 3.05 |
| `node-delete` | 0.11 | 0.34 | 0.12 | 1 | 0.79 | 2.8 |
| `edge-create` | 0.17 | 0.14 | 0.23 | 0.36 | 0.49 | 2.23 |
| `edge-delete` | 0.1 | 0.2 | 0.13 | 0.53 | 0.69 | 2.41 |
| `point-read` | 0.12 | 0.1 | 0.17 | 0.17 | – | – |
| `endpoint-read` | 0.23 | 0.18 | 0.32 | 0.39 | – | – |
| `tx-empty` | 0.09 | 0.09 | 0.35 | 0.45 | 0.09 | 0.49 |
| `tx-create-1` | 0.24 | 0.25 | 0.58 | 0.95 | 0.49 | 2.37 |
| `tx-create-10` | 1.32 | 0.99 | 2.02 | 3.35 | 1.67 | 6.26 |
| `batch-1` | 0.2 | 0.13 | 0.26 | 0.55 | 0.42 | 1.98 |
| `batch-10` | 0.27 | 0.31 | 0.51 | 1.13 | 0.89 | 3.71 |
| `batch-100` | 1.7 | 1.01 | 3.43 | 8.77 | 4 | 22.2 |
| `batch-1000` | 7.62 | 18.7 | 30.4 | 74.1 | 31 | 208 |

## PostgreSQL, 256-byte documents: server CPU milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.11 | 0.12 | 0.1 | 0.12 | 1.02 | 1.2 |
| `unique-create` | 0.12 | 0.29 | – | 0.32 | 1.78 | 1.86 |
| `node-update` | 0.08 | 0.18 | 0.1 | 0.2 | 1.3 | 1.35 |
| `node-cas` | 0.06 | 0.57 | – | 0.65 | 1.38 | 1.49 |
| `node-delete` | 0.12 | 0.33 | 0.11 | 0.42 | 1.84 | 1.92 |
| `edge-create` | 0.13 | 0.17 | 0.12 | 0.2 | 1.38 | 1.42 |
| `edge-delete` | 0.14 | 0.22 | 0.13 | 0.26 | 1.65 | 1.59 |
| `point-read` | 0.04 | 0.03 | 0.04 | 0.04 | – | – |
| `endpoint-read` | 0.08 | 0.07 | 0.09 | 0.08 | – | – |
| `tx-empty` | 0.03 | 0.03 | 0.04 | 0.04 | 0.03 | 0.04 |
| `tx-create-1` | 0.15 | 0.29 | 0.19 | 0.33 | 1.11 | 1.22 |
| `tx-create-10` | 1 | 1.4 | 1.37 | 1.57 | 2.53 | 2.75 |
| `batch-1` | 0.12 | 0.11 | 0.1 | 0.13 | 1.03 | 1.05 |
| `batch-10` | 0.31 | 0.32 | 0.33 | 0.36 | 1.47 | 1.46 |
| `batch-100` | 2.47 | 2.24 | 2.87 | 2.66 | 7.42 | 7.19 |
| `batch-1000` | 23.1 | 99.7 | 25.3 | 96.4 | 259 | 241 |

## PostgreSQL, 256-byte documents: planning milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0 | 0 | 0 | 0 | 0.33 | 0.39 |
| `unique-create` | 0 | 0 | – | 0 | 0.65 | 0.67 |
| `node-update` | 0 | 0 | 0 | 0 | 0.46 | 0.47 |
| `node-cas` | 0 | 0.24 | – | 0.27 | 0.55 | 0.59 |
| `node-delete` | 0 | 0 | 0 | 0 | 0.66 | 0.69 |
| `edge-create` | 0 | 0 | 0 | 0 | 0.49 | 0.5 |
| `edge-delete` | 0 | 0 | 0 | 0 | 0.57 | 0.51 |
| `point-read` | 0 | 0 | 0 | 0 | – | – |
| `endpoint-read` | 0 | 0 | 0 | 0 | – | – |
| `tx-empty` | 0 | 0 | 0 | 0 | 0 | 0 |
| `tx-create-1` | 0 | 0.06 | 0.01 | 0.06 | 0.37 | 0.39 |
| `tx-create-10` | 0 | 0.16 | 0.11 | 0.17 | 0.37 | 0.4 |
| `batch-1` | 0 | 0 | 0 | 0 | 0.34 | 0.35 |
| `batch-10` | 0 | 0 | 0 | 0 | 0.23 | 0.23 |
| `batch-100` | 0 | 0 | 0 | 0 | 0.59 | 0.6 |
| `batch-1000` | 0 | 2.03 | 0 | 1.67 | 3.98 | 2.99 |

## PostgreSQL, 256-byte documents: execution milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.04 | 0.04 | 0.04 | 0.05 | 0.13 | 0.16 |
| `unique-create` | 0.05 | 0.17 | – | 0.17 | 0.27 | 0.29 |
| `node-update` | 0.02 | 0.06 | 0.03 | 0.05 | 0.18 | 0.19 |
| `node-cas` | 0.02 | 0.04 | – | 0.05 | 0.17 | 0.19 |
| `node-delete` | 0.06 | 0.14 | 0.06 | 0.18 | 0.32 | 0.34 |
| `edge-create` | 0.06 | 0.08 | 0.05 | 0.09 | 0.22 | 0.23 |
| `edge-delete` | 0.08 | 0.11 | 0.08 | 0.13 | 0.34 | 0.35 |
| `point-read` | 0.01 | 0.01 | 0.01 | 0.01 | – | – |
| `endpoint-read` | 0.05 | 0.03 | 0.06 | 0.04 | – | – |
| `tx-empty` | 0 | 0 | 0 | 0 | 0 | 0 |
| `tx-create-1` | 0.04 | 0.05 | 0.04 | 0.06 | 0.15 | 0.17 |
| `tx-create-10` | 0.37 | 0.37 | 0.39 | 0.42 | 0.71 | 0.77 |
| `batch-1` | 0.04 | 0.04 | 0.03 | 0.05 | 0.13 | 0.14 |
| `batch-10` | 0.23 | 0.21 | 0.22 | 0.23 | 0.52 | 0.52 |
| `batch-100` | 2.13 | 1.74 | 2.31 | 1.99 | 4.07 | 3.8 |
| `batch-1000` | 20.2 | 85.9 | 21.2 | 85.2 | 233 | 218 |

## PostgreSQL, 4096-byte documents: p50 milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.4 | 0.45 | 0.5 | 0.61 | 2.36 | 3.89 |
| `unique-create` | 0.5 | 0.64 | – | 1.29 | 3.1 | 5.14 |
| `node-update` | 0.47 | 0.76 | 0.47 | 1.36 | 2.91 | 4.59 |
| `node-cas` | 0.34 | 1.55 | – | 3.5 | 2.67 | 5.03 |
| `node-delete` | 0.32 | 1.3 | 0.37 | 2.06 | 3.8 | 5.68 |
| `edge-create` | 0.44 | 0.46 | 0.49 | 0.62 | 2.66 | 4.13 |
| `edge-delete` | 0.39 | 0.69 | 0.42 | 1.03 | 3.09 | 4.56 |
| `point-read` | 0.27 | 0.25 | 0.32 | 0.34 | – | – |
| `endpoint-read` | 0.41 | 0.37 | 0.47 | 0.47 | – | – |
| `tx-empty` | 0.24 | 0.25 | 0.51 | 0.6 | 0.25 | 0.72 |
| `tx-create-1` | 0.78 | 1.02 | 1.36 | 1.9 | 2.32 | 4.01 |
| `tx-create-10` | 3.75 | 4.38 | 5.41 | 6.68 | 7.16 | 12 |
| `batch-1` | 0.51 | 0.39 | 0.52 | 0.71 | 2.18 | 3.71 |
| `batch-10` | 1.11 | 1.03 | 1.21 | 1.73 | 4.05 | 6.48 |
| `batch-100` | 7.41 | 7.2 | 8.55 | 12.9 | 16.9 | 35.5 |
| `batch-1000` | 75.5 | 130 | 86.7 | 190 | 299 | 476 |

## PostgreSQL, 4096-byte documents: p99 milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.66 | 0.73 | 0.77 | 1 | 3.32 | 5.58 |
| `unique-create` | 0.81 | 0.86 | – | 2.18 | 4.3 | 7.07 |
| `node-update` | 0.78 | 1.24 | 0.69 | 2.18 | 4.57 | 6.74 |
| `node-cas` | 0.58 | 2.71 | – | 5.17 | 3.86 | 7.37 |
| `node-delete` | 0.64 | 2.15 | 0.65 | 2.84 | 5.4 | 7.9 |
| `edge-create` | 0.74 | 0.79 | 0.81 | 1.27 | 3.62 | 6 |
| `edge-delete` | 0.67 | 1.12 | 0.73 | 1.85 | 4.22 | 6.15 |
| `point-read` | 0.49 | 0.46 | 0.55 | 0.59 | – | – |
| `endpoint-read` | 0.64 | 0.58 | 0.71 | 0.76 | – | – |
| `tx-empty` | 0.52 | 0.58 | 0.91 | 1.05 | 0.54 | 1.35 |
| `tx-create-1` | 1.28 | 1.65 | 2.2 | 2.93 | 3.23 | 5.84 |
| `tx-create-10` | 8.12 | 8.94 | 9.36 | 11.9 | 12 | 17.3 |
| `batch-1` | 0.8 | 0.59 | 0.86 | 1.18 | 3.25 | 5.53 |
| `batch-10` | 1.81 | 3 | 2.36 | 5.23 | 8.31 | 11.5 |
| `batch-100` | 12.6 | 9.75 | 15.6 | 22 | 24.3 | 48.5 |
| `batch-1000` | 88.8 | 161 | 106 | 228 | 320 | 505 |

## PostgreSQL, 4096-byte documents: sequential exchanges per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 1 | 1 | 1 | 1 | 5 | 5 |
| `unique-create` | 1 | 1 | – | 1 | 5 | 5 |
| `node-update` | 1 | 2 | 1 | 2 | 6 | 6 |
| `node-cas` | 1 | 4 | – | 4 | 5 | 5 |
| `node-delete` | 1 | 5 | 1 | 5 | 9 | 9 |
| `edge-create` | 1 | 1 | 1 | 1 | 5 | 5 |
| `edge-delete` | 1 | 2 | 1 | 2 | 7 | 7 |
| `point-read` | 1 | 1 | 1 | 1 | – | – |
| `endpoint-read` | 1 | 1 | 1 | 1 | – | – |
| `tx-empty` | 2 | 2 | 2 | 2 | 2 | 2 |
| `tx-create-1` | 3 | 3 | 3 | 3 | 5 | 5 |
| `tx-create-10` | 12 | 12 | 12 | 12 | 17 | 17 |
| `batch-1` | 1 | 1 | 1 | 1 | 5 | 5 |
| `batch-10` | 1 | 1 | 1 | 1 | 7 | 7 |
| `batch-100` | 1 | 1 | 1 | 1 | 7 | 7 |
| `batch-1000` | 1 | 19 | 1 | 19 | 25 | 25 |

## PostgreSQL, 4096-byte documents: bytes sent per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 4,212 | 4,297 | 4,275 | 4,297 | 12,825 | 12,825 |
| `unique-create` | 4,239 | 4,391 | – | 4,391 | 19,138 | 19,138 |
| `node-update` | 4,190 | 16,797 | 4,203 | 16,797 | 17,291 | 17,291 |
| `node-cas` | 108 | 3,094 | – | 3,094 | 11,073 | 11,073 |
| `node-delete` | 93 | 524 | 106 | 524 | 9,984 | 9,984 |
| `edge-create` | 137 | 314 | 233 | 314 | 5,390 | 5,390 |
| `edge-delete` | 91 | 233 | 95 | 233 | 4,936 | 4,936 |
| `point-read` | 55 | 71 | 71 | 71 | – | – |
| `endpoint-read` | 56 | 143 | 83 | 143 | – | – |
| `tx-empty` | 23 | 23 | 23 | 23 | 23 | 23 |
| `tx-create-1` | 4,235 | 4,855 | 4,530 | 4,855 | 12,825 | 12,825 |
| `tx-create-10` | 42,143 | 45,463 | 45,093 | 45,463 | 92,604 | 92,604 |
| `batch-1` | 4,223 | 4,304 | 4,275 | 4,304 | 12,801 | 12,801 |
| `batch-10` | 41,393 | 42,518 | 42,381 | 42,518 | 90,242 | 90,242 |
| `batch-100` | 413,093 | 424,658 | 423,441 | 424,658 | 877,557 | 877,557 |
| `batch-1000` | 4,130,093 | 4,247,180 | 4,234,041 | 4,247,180 | 8,770,785 | 8,770,785 |

## PostgreSQL, 4096-byte documents: client CPU milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.16 | 0.14 | 0.22 | 0.32 | 0.5 | 2.36 |
| `unique-create` | 0.18 | 0.14 | – | 0.95 | 0.71 | 2.76 |
| `node-update` | 0.2 | 0.36 | 0.2 | 0.91 | 0.87 | 2.81 |
| `node-cas` | 0.11 | 0.37 | – | 2.22 | 0.56 | 3.06 |
| `node-delete` | 0.1 | 0.37 | 0.13 | 1.02 | 1.05 | 3.03 |
| `edge-create` | 0.18 | 0.13 | 0.23 | 0.31 | 0.49 | 2.29 |
| `edge-delete` | 0.11 | 0.21 | 0.14 | 0.53 | 0.66 | 2.37 |
| `point-read` | 0.15 | 0.12 | 0.19 | 0.21 | – | – |
| `endpoint-read` | 0.26 | 0.19 | 0.34 | 0.35 | – | – |
| `tx-empty` | 0.1 | 0.1 | 0.35 | 0.43 | 0.1 | 0.54 |
| `tx-create-1` | 0.3 | 0.33 | 0.77 | 1.15 | 0.51 | 2.5 |
| `tx-create-10` | 1.79 | 1.96 | 2.99 | 4.16 | 3.2 | 7.21 |
| `batch-1` | 0.2 | 0.12 | 0.24 | 0.51 | 0.5 | 2.25 |
| `batch-10` | 0.51 | 0.8 | 0.97 | 2.06 | 2.24 | 4.98 |
| `batch-100` | 3.52 | 4.37 | 7.8 | 13.4 | 12.8 | 33.7 |
| `batch-1000` | 31.3 | 49.3 | 61.1 | 122 | 92.5 | 289 |

## PostgreSQL, 4096-byte documents: server CPU milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.11 | 0.14 | 0.13 | 0.15 | 1.19 | 1.24 |
| `unique-create` | 0.14 | 0.29 | – | 0.32 | 1.81 | 1.95 |
| `node-update` | 0.12 | 0.24 | 0.11 | 0.28 | 1.49 | 1.56 |
| `node-cas` | 0.1 | 0.7 | – | 1.02 | 1.44 | 1.79 |
| `node-delete` | 0.11 | 0.37 | 0.11 | 0.42 | 1.91 | 1.97 |
| `edge-create` | 0.13 | 0.16 | 0.12 | 0.17 | 1.43 | 1.44 |
| `edge-delete` | 0.14 | 0.22 | 0.13 | 0.26 | 1.51 | 1.57 |
| `point-read` | 0.04 | 0.05 | 0.05 | 0.05 | – | – |
| `endpoint-read` | 0.08 | 0.07 | 0.09 | 0.08 | – | – |
| `tx-empty` | 0.03 | 0.03 | 0.04 | 0.04 | 0.03 | 0.04 |
| `tx-create-1` | 0.17 | 0.36 | 0.29 | 0.42 | 1.16 | 1.29 |
| `tx-create-10` | 1.08 | 1.78 | 1.68 | 1.8 | 3.29 | 3.38 |
| `batch-1` | 0.14 | 0.12 | 0.12 | 0.13 | 1.08 | 1.14 |
| `batch-10` | 0.62 | 0.61 | 0.54 | 0.56 | 2.2 | 1.99 |
| `batch-100` | 5.66 | 5.2 | 4.87 | 4.85 | 13.1 | 14 |
| `batch-1000` | 62.3 | 112 | 52.2 | 114 | 262 | 287 |

## PostgreSQL, 4096-byte documents: planning milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0 | 0 | 0 | 0 | 0.38 | 0.39 |
| `unique-create` | 0 | 0 | – | 0 | 0.68 | 0.69 |
| `node-update` | 0 | 0 | 0 | 0 | 0.49 | 0.51 |
| `node-cas` | 0 | 0.29 | – | 0.3 | 0.55 | 0.59 |
| `node-delete` | 0 | 0 | 0 | 0 | 0.68 | 0.69 |
| `edge-create` | 0 | 0 | 0 | 0 | 0.51 | 0.51 |
| `edge-delete` | 0 | 0 | 0 | 0 | 0.48 | 0.5 |
| `point-read` | 0 | 0 | 0 | 0 | – | – |
| `endpoint-read` | 0 | 0 | 0 | 0 | – | – |
| `tx-empty` | 0 | 0 | 0 | 0 | 0 | 0 |
| `tx-create-1` | 0 | 0.07 | 0.02 | 0.07 | 0.37 | 0.4 |
| `tx-create-10` | 0 | 0.18 | 0.12 | 0.17 | 0.44 | 0.42 |
| `batch-1` | 0 | 0 | 0 | 0 | 0.34 | 0.36 |
| `batch-10` | 0 | 0 | 0 | 0 | 0.31 | 0.25 |
| `batch-100` | 0 | 0 | 0 | 0 | 1 | 1.1 |
| `batch-1000` | 0 | 1.45 | 0 | 1.47 | 8.47 | 9.05 |

## PostgreSQL, 4096-byte documents: execution milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.05 | 0.06 | 0.06 | 0.07 | 0.2 | 0.21 |
| `unique-create` | 0.06 | 0.18 | – | 0.19 | 0.3 | 0.33 |
| `node-update` | 0.04 | 0.09 | 0.04 | 0.1 | 0.25 | 0.26 |
| `node-cas` | 0.05 | 0.11 | – | 0.35 | 0.23 | 0.48 |
| `node-delete` | 0.06 | 0.16 | 0.06 | 0.18 | 0.35 | 0.36 |
| `edge-create` | 0.06 | 0.07 | 0.05 | 0.08 | 0.23 | 0.23 |
| `edge-delete` | 0.08 | 0.11 | 0.08 | 0.12 | 0.33 | 0.36 |
| `point-read` | 0.01 | 0.01 | 0.01 | 0.01 | – | – |
| `endpoint-read` | 0.05 | 0.03 | 0.06 | 0.03 | – | – |
| `tx-empty` | 0 | 0 | 0 | 0 | 0 | 0 |
| `tx-create-1` | -0.13 | 0.08 | 0.08 | 0.09 | 0.19 | 0.21 |
| `tx-create-10` | 0.55 | 0.59 | 0.61 | 0.6 | 1.15 | 1.22 |
| `batch-1` | 0.05 | 0.05 | 0.05 | 0.06 | 0.17 | 0.19 |
| `batch-10` | 0.41 | 0.43 | 0.39 | 0.38 | 0.91 | 0.88 |
| `batch-100` | 2.28 | 3.93 | 3.74 | 3.63 | 7.69 | 7.55 |
| `batch-1000` | 41.6 | 94.1 | 40 | 95.1 | 217 | 234 |

## PostgreSQL, 65536-byte documents: p50 milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 1.2 | 1.11 | 1.25 | 1.41 | 3.72 | 5.21 |
| `unique-create` | 1.05 | 1.24 | – | 2.16 | 3.96 | 6.57 |
| `node-update` | 1.07 | 2.09 | 1.21 | 3.14 | 4.11 | 6.11 |
| `node-cas` | 0.67 | 2.15 | – | 3.96 | 3.83 | 6.76 |
| `node-delete` | 0.35 | 1.68 | 0.41 | 2.5 | 5.54 | 7.49 |
| `edge-create` | 0.44 | 0.51 | 0.5 | 0.79 | 2.95 | 4.32 |
| `edge-delete` | 0.39 | 0.67 | 0.46 | 1.08 | 2.97 | 4.86 |
| `point-read` | 0.55 | 0.51 | 0.6 | 0.55 | – | – |
| `endpoint-read` | 0.41 | 0.37 | 0.48 | 0.53 | – | – |
| `tx-empty` | 0.29 | 0.29 | 0.6 | 0.71 | 0.23 | 0.81 |
| `tx-create-1` | 1.7 | 1.81 | 2.49 | 3 | 3.76 | 5.95 |
| `tx-create-10` | 11.1 | 10.7 | 13.1 | 16.1 | 19.2 | 26.9 |
| `batch-1` | 1.3 | 0.99 | 1.21 | 1.39 | 3.33 | 5.09 |
| `batch-10` | 7.57 | 5.89 | 7.45 | 7.97 | 13.9 | 20.5 |
| `batch-100` | 86.4 | 62.5 | 70.1 | 78.6 | 123 | 171 |

## PostgreSQL, 65536-byte documents: p99 milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 1.7 | 1.66 | 1.88 | 1.99 | 4.74 | 9.73 |
| `unique-create` | 1.77 | 2.23 | – | 3.34 | 4.53 | 13.2 |
| `node-update` | 1.59 | 5.28 | 1.78 | 7.23 | 8.39 | 11.9 |
| `node-cas` | 0.84 | 4.08 | – | 5.14 | 4.98 | 10.9 |
| `node-delete` | 0.6 | 5.29 | 0.72 | 6.76 | 10 | 14.1 |
| `edge-create` | 0.73 | 0.89 | 0.91 | 1.29 | 4.11 | 5.89 |
| `edge-delete` | 0.73 | 1.13 | 0.79 | 1.82 | 3.65 | 6.14 |
| `point-read` | 0.84 | 0.84 | 0.89 | 0.96 | – | – |
| `endpoint-read` | 0.6 | 0.59 | 0.77 | 0.84 | – | – |
| `tx-empty` | 0.58 | 0.79 | 0.99 | 1.56 | 0.85 | 1.12 |
| `tx-create-1` | 2.3 | 3.09 | 3.39 | 4.16 | 5.05 | 12.4 |
| `tx-create-10` | 17.9 | 17.5 | 20.5 | 21.8 | 28.9 | 35.5 |
| `batch-1` | 1.97 | 1.55 | 1.67 | 2.24 | 5.33 | 9.75 |
| `batch-10` | 13 | 12.2 | 13.2 | 13.5 | 21.4 | 27.9 |
| `batch-100` | 105 | 76.7 | 89.1 | 101 | 148 | 214 |

## PostgreSQL, 65536-byte documents: sequential exchanges per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 1 | 1 | 1 | 1 | 5 | 5 |
| `unique-create` | 1 | 1 | – | 1 | 5 | 5 |
| `node-update` | 1 | 2 | 1 | 2 | 6 | 6 |
| `node-cas` | 1 | 4 | – | 4 | 5 | 5 |
| `node-delete` | 1 | 5 | 1 | 5 | 9 | 9 |
| `edge-create` | 1 | 1 | 1 | 1 | 5 | 5 |
| `edge-delete` | 1 | 2 | 1 | 2 | 7 | 7 |
| `point-read` | 1 | 1 | 1 | 1 | – | – |
| `endpoint-read` | 1 | 1 | 1 | 1 | – | – |
| `tx-empty` | 2 | 2 | 2 | 2 | 2 | 2 |
| `tx-create-1` | 3 | 3 | 3 | 3 | 5 | 5 |
| `tx-create-10` | 12 | 12 | 12 | 12 | 17 | 17 |
| `batch-1` | 1 | 1 | 1 | 1 | 5 | 5 |
| `batch-10` | 1 | 1 | 1 | 1 | 7 | 7 |
| `batch-100` | 1 | 1 | 1 | 1 | 7 | 7 |

## PostgreSQL, 65536-byte documents: bytes sent per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 65,652 | 65,737 | 65,715 | 65,737 | 135,705 | 135,705 |
| `unique-create` | 65,679 | 65,831 | – | 65,831 | 142,017 | 142,017 |
| `node-update` | 65,630 | 262,556 | 65,643 | 262,556 | 201,609 | 201,609 |
| `node-cas` | 108 | 3,094 | – | 3,094 | 72,514 | 72,514 |
| `node-delete` | 93 | 523 | 106 | 523 | 71,422 | 71,422 |
| `edge-create` | 137 | 315 | 233 | 315 | 5,391 | 5,391 |
| `edge-delete` | 91 | 233 | 95 | 233 | 4,936 | 4,936 |
| `point-read` | 55 | 71 | 71 | 71 | – | – |
| `endpoint-read` | 56 | 143 | 83 | 143 | – | – |
| `tx-empty` | 23 | 23 | 23 | 23 | 23 | 23 |
| `tx-create-1` | 65,675 | 66,295 | 65,970 | 66,295 | 135,705 | 135,705 |
| `tx-create-10` | 656,543 | 659,863 | 659,493 | 659,863 | 1,321,402 | 1,321,402 |
| `batch-1` | 65,663 | 65,744 | 65,715 | 65,744 | 135,681 | 135,681 |
| `batch-10` | 655,793 | 656,918 | 656,781 | 656,918 | 1,319,040 | 1,319,040 |
| `batch-100` | 6,557,093 | 6,568,658 | 6,567,441 | 6,568,658 | 13,165,557 | 13,165,557 |

## PostgreSQL, 65536-byte documents: client CPU milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.52 | 0.4 | 0.56 | 0.65 | 0.81 | 4.82 |
| `unique-create` | 0.44 | 0.4 | – | 1.46 | 0.69 | 5.75 |
| `node-update` | 0.46 | 2.12 | 0.52 | 4.73 | 3.33 | 6.7 |
| `node-cas` | 0.12 | 1.24 | – | 2.58 | 0.98 | 5.59 |
| `node-delete` | 0.11 | 1.35 | 0.16 | 2.3 | 4.03 | 7.14 |
| `edge-create` | 0.19 | 0.19 | 0.29 | 0.47 | 0.58 | 2.37 |
| `edge-delete` | 0.14 | 0.25 | 0.17 | 0.59 | 0.69 | 2.35 |
| `point-read` | 0.28 | 0.25 | 0.35 | 0.33 | – | – |
| `endpoint-read` | 0.23 | 0.22 | 0.37 | 0.38 | – | – |
| `tx-empty` | 0.17 | 0.11 | 0.44 | 0.55 | 0.09 | 0.6 |
| `tx-create-1` | 0.59 | 0.75 | 1.24 | 1.58 | 0.83 | 5.62 |
| `tx-create-10` | 10.4 | 7.37 | 13.1 | 16.7 | 11.2 | 28.2 |
| `batch-1` | 0.51 | 0.35 | 0.52 | 0.8 | 1.11 | 4.82 |
| `batch-10` | 4.63 | 4.53 | 7.4 | 8 | 8.92 | 20.1 |
| `batch-100` | 35.6 | 50.2 | 50.3 | 57.3 | 73.9 | 110 |

## PostgreSQL, 65536-byte documents: server CPU milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.55 | 0.6 | 0.58 | 0.65 | 1.99 | 1.86 |
| `unique-create` | 0.48 | 0.67 | – | 0.68 | 2.34 | 2.63 |
| `node-update` | 0.49 | 0.85 | 0.59 | 1.04 | 2.22 | 2.21 |
| `node-cas` | 0.35 | 1.01 | – | 1.06 | 2.16 | 2.36 |
| `node-delete` | 0.1 | 0.45 | 0.11 | 0.5 | 2.7 | 2.7 |
| `edge-create` | 0.12 | 0.18 | 0.13 | 0.22 | 1.64 | 1.49 |
| `edge-delete` | 0.12 | 0.21 | 0.13 | 0.23 | 1.39 | 1.46 |
| `point-read` | 0.13 | 0.12 | 0.14 | 0.12 | – | – |
| `endpoint-read` | 0.08 | 0.08 | 0.09 | 0.08 | – | – |
| `tx-empty` | 0.04 | 0.04 | 0.04 | 0.05 | 0.03 | 0.04 |
| `tx-create-1` | 0.54 | 0.83 | 0.89 | 1.06 | 2.1 | 2.17 |
| `tx-create-10` | 4.9 | 5.65 | 6.18 | 6.97 | 11.8 | 11.6 |
| `batch-1` | 0.65 | 0.47 | 0.56 | 0.51 | 1.82 | 1.8 |
| `batch-10` | 5.84 | 4.5 | 5.22 | 4.78 | 9.86 | 11.4 |
| `batch-100` | 72.9 | 46.9 | 44.8 | 46.6 | 96.2 | 104 |

## PostgreSQL, 65536-byte documents: planning milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0 | 0 | 0 | 0 | 0.45 | 0.39 |
| `unique-create` | 0 | 0 | – | 0 | 0.64 | 0.73 |
| `node-update` | 0 | 0 | 0 | 0 | 0.5 | 0.5 |
| `node-cas` | 0 | 0.28 | – | 0.29 | 0.62 | 0.65 |
| `node-delete` | 0 | 0 | 0 | 0 | 0.83 | 0.8 |
| `edge-create` | 0 | 0 | 0 | 0 | 0.56 | 0.49 |
| `edge-delete` | 0 | 0 | 0 | 0 | 0.46 | 0.47 |
| `point-read` | 0 | 0 | 0 | 0 | – | – |
| `endpoint-read` | 0 | 0 | 0 | 0 | – | – |
| `tx-empty` | 0 | 0 | 0 | 0 | 0 | 0 |
| `tx-create-1` | 0 | 0.07 | 0.04 | 0.11 | 0.49 | 0.45 |
| `tx-create-10` | 0 | 0.2 | 0.32 | 0.38 | 0.73 | 0.74 |
| `batch-1` | 0 | 0 | 0 | 0 | 0.41 | 0.37 |
| `batch-10` | 0 | 0 | 0 | 0 | 0.73 | 0.73 |
| `batch-100` | 0 | 0 | -0.05 | 0 | 5.88 | 5.64 |

## PostgreSQL, 65536-byte documents: execution milliseconds per operation

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 0.36 | 0.41 | 0.33 | 0.4 | 0.73 | 0.74 |
| `unique-create` | 0.32 | 0.45 | – | 0.45 | 0.72 | 0.81 |
| `node-update` | 0.31 | 0.49 | 0.33 | 0.59 | 0.86 | 0.83 |
| `node-cas` | 0.29 | 0.36 | – | 0.36 | 0.74 | 0.83 |
| `node-delete` | 0.05 | 0.21 | 0.05 | 0.24 | 0.82 | 0.84 |
| `edge-create` | 0.05 | 0.08 | 0.05 | 0.1 | 0.31 | 0.27 |
| `edge-delete` | 0.06 | 0.09 | 0.07 | 0.1 | 0.26 | 0.28 |
| `point-read` | 0.1 | 0.1 | 0.11 | 0.09 | – | – |
| `endpoint-read` | 0.05 | 0.03 | 0.06 | 0.03 | – | – |
| `tx-empty` | 0 | 0 | 0 | 0 | 0 | 0 |
| `tx-create-1` | 0.32 | 0.41 | 0.4 | 0.39 | 0.78 | 0.83 |
| `tx-create-10` | 3.26 | 3.55 | 3.53 | 3.92 | 7.07 | 7.22 |
| `batch-1` | 0.35 | 0.31 | 0.32 | 0.31 | 0.68 | 0.71 |
| `batch-10` | 3.4 | 3.25 | 3.33 | 3.08 | 6.21 | 6.36 |
| `batch-100` | 39.9 | 36.2 | 28.1 | 35.6 | 62.8 | 63 |

## PostgreSQL, first operation of a process: milliseconds

| Workload | Minimal SQL | Same SQL, bare driver | Backend API | Store | Same SQL, history | Store, history |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `node-create` | 1.84 | 2.24 | 1.52 | 4.18 | 4.97 | 12.6 |
| `unique-create` | 1.7 | 3.63 | – | 8.79 | 6.31 | 16 |
| `node-update` | 1.94 | 4.43 | 1.73 | 6.68 | 6.04 | 12.5 |
| `node-cas` | 2.24 | 3.85 | – | 25.2 | 5.77 | 23.2 |
| `node-delete` | 1.71 | 5 | 1.43 | 7.96 | 7.78 | 12.3 |
| `edge-create` | 1.63 | 2.77 | 2.61 | 6.14 | 7.54 | 14.6 |
| `edge-delete` | 1.95 | 3.61 | 1.72 | 3.86 | 6.36 | 11.1 |
| `point-read` | 1.48 | 1.47 | 1.02 | 1.65 | – | – |
| `endpoint-read` | 1.97 | 2 | 2.61 | 2.9 | – | – |
| `tx-empty` | 0.98 | 0.7 | 1.74 | 6.65 | 0.86 | 5.67 |
| `tx-create-1` | 2.37 | 2.71 | 3.41 | 12.5 | 6.16 | 15 |
| `tx-create-10` | 7.03 | 5.56 | 9.32 | 25.3 | 9 | 22.8 |
| `batch-1` | 2.06 | 1.94 | 1.39 | 2.11 | 4.91 | 8.28 |
| `batch-10` | 2.05 | 2.37 | 1.97 | 2.85 | 5.74 | 8.84 |
| `batch-100` | 4.91 | 5.68 | 7.19 | 15.8 | 12.3 | 33.7 |
| `batch-1000` | 46.3 | 55.1 | 117 | 282 | 76.6 | 225 |

## PostgreSQL, one graph lock: throughput and phases (milliseconds)

| Workload | Entities | One-way delay | Clients | Per second | p50 | p99 | 1 / held | begin | lockRequest | writes | flush | commit | held | Failed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `create` | independent | 0 | 1 | 247 | 3.94 | 5.64 | 357 | 0.24 | 0.49 | 0.46 | 1.27 | 0.35 | 2.8 | 0 |
| `create` | independent | 0 | 8 | 322 | 23.9 | 46.8 | 340 | 0.32 | 21.3 | 0.6 | 1.26 | 0.38 | 2.95 | 0 |
| `create` | independent | 0 | 32 | 318 | 98.2 | 149 | 333 | 0.32 | 98.2 | 0.62 | 1.29 | 0.4 | 3.01 | 0 |
| `create` | independent | 0.5 | 1 | 102 | 9.43 | 20.3 | 156 | 1.32 | 1.57 | 1.54 | 2.55 | 1.46 | 6.41 | 0 |
| `create` | independent | 0.5 | 8 | 160 | 48.8 | 101 | 166 | 1.3 | 42.1 | 1.58 | 2.26 | 1.44 | 6.04 | 0 |
| `create` | independent | 0.5 | 32 | 149 | 211 | 281 | 154 | 1.3 | 207 | 1.7 | 2.37 | 1.5 | 6.48 | 0 |
| `create` | independent | 2.5 | 1 | 31.7 | 30.9 | 85.9 | 51.3 | 5.45 | 5.76 | 5.73 | 7 | 5.58 | 19.5 | 0 |
| `create` | independent | 2.5 | 8 | 51.2 | 151 | 206 | 51.9 | 5.39 | 131 | 5.82 | 6.73 | 5.71 | 19.3 | 0 |
| `create` | independent | 2.5 | 32 | 51.8 | 622 | 750 | 52.6 | 6.12 | 606 | 5.89 | 6.5 | 5.61 | 19 | 0 |
| `create` | graphs | 0 | 1 | 267 | 3.59 | 5.31 | 382 | 0.25 | 0.43 | 0.44 | 1.17 | 0.38 | 2.62 | 0 |
| `create` | graphs | 0 | 8 | 758 | 10.4 | 24.7 | 143 | 1.69 | 1.64 | 1.65 | 2.71 | 2.04 | 6.98 | 0 |
| `create` | graphs | 0 | 32 | 750 | 38 | 83.3 | 37.7 | 8.12 | 8.05 | 8.38 | 9.12 | 8.39 | 26.5 | 0 |
| `create` | graphs | 0.5 | 1 | 103 | 9.42 | 18.1 | 158 | 1.31 | 1.56 | 1.55 | 2.46 | 1.5 | 6.34 | 0 |
| `create` | graphs | 0.5 | 8 | 669 | 11.6 | 25.9 | 130 | 2.01 | 2 | 2.13 | 2.97 | 1.98 | 7.72 | 0 |
| `create` | graphs | 0.5 | 32 | 799 | 33.6 | 77.5 | 40 | 7.33 | 7.74 | 7.9 | 8.57 | 7.98 | 25 | 0 |
| `create` | graphs | 2.5 | 1 | 32.7 | 30.2 | 55.6 | 53 | 5.39 | 5.68 | 5.65 | 6.7 | 5.56 | 18.9 | 0 |
| `create` | graphs | 2.5 | 8 | 265 | 30 | 60.1 | 53.1 | 5.72 | 5.81 | 5.96 | 6.43 | 5.68 | 18.8 | 0 |
| `create` | graphs | 2.5 | 32 | 643 | 48.6 | 75.2 | 33 | 9.94 | 9.41 | 9.58 | 10.8 | 9.14 | 30.3 | 0 |
| `update` | independent | 0 | 1 | 206 | 4.73 | 7.24 | 275 | 0.25 | 0.48 | 1.17 | 1.34 | 0.37 | 3.64 | 0 |
| `update` | independent | 0 | 8 | 259 | 29.6 | 76.4 | 273 | 0.34 | 26.4 | 1.27 | 1.25 | 0.41 | 3.67 | 0 |
| `update` | independent | 0 | 32 | 262 | 117 | 189 | 274 | 0.39 | 119 | 1.32 | 1.2 | 0.41 | 3.66 | 0 |
| `update` | independent | 0.5 | 1 | 85 | 11.3 | 31.2 | 122 | 1.31 | 1.69 | 3.36 | 2.54 | 1.44 | 8.17 | 0 |
| `update` | independent | 0.5 | 8 | 120 | 64.6 | 127 | 124 | 1.29 | 56.7 | 3.34 | 2.43 | 1.46 | 8.09 | 0 |
| `update` | independent | 0.5 | 32 | 119 | 264 | 336 | 122 | 1.39 | 260 | 3.45 | 2.39 | 1.48 | 8.17 | 0 |
| `update` | independent | 2.5 | 1 | 26.9 | 36.7 | 87.1 | 39.3 | 5.42 | 5.72 | 11.8 | 7.01 | 5.55 | 25.4 | 0 |
| `update` | independent | 2.5 | 8 | 39.7 | 198 | 252 | 40.1 | 5.38 | 171 | 11.6 | 6.78 | 5.54 | 24.9 | 0 |
| `update` | independent | 2.5 | 32 | 38.2 | 817 | 955 | 38.6 | 6.4 | 799 | 12.4 | 6.91 | 5.61 | 25.9 | 0 |
| `update` | conflicting | 0 | 1 | 225 | 4.26 | 6.66 | 309 | 0.25 | 0.47 | 1 | 1.21 | 0.36 | 3.24 | 0 |
| `update` | conflicting | 0 | 8 | 251 | 30.7 | 86.8 | 264 | 0.36 | 27.3 | 1.28 | 1.33 | 0.4 | 3.79 | 0 |
| `update` | conflicting | 0 | 32 | 237 | 132 | 197 | 249 | 0.36 | 130 | 1.34 | 1.4 | 0.45 | 4.01 | 0 |
| `update` | conflicting | 0.5 | 1 | 79 | 12.1 | 32.2 | 112 | 1.38 | 1.65 | 3.61 | 2.83 | 1.46 | 8.91 | 0 |
| `update` | conflicting | 0.5 | 8 | 109 | 72 | 143 | 111 | 1.39 | 64 | 3.63 | 2.8 | 1.55 | 9.02 | 0 |
| `update` | conflicting | 0.5 | 32 | 113 | 279 | 372 | 117 | 1.32 | 279 | 3.47 | 2.52 | 1.63 | 8.57 | 0 |
| `update` | conflicting | 2.5 | 1 | 25.9 | 38.2 | 91.6 | 37.7 | 5.53 | 5.85 | 12.1 | 7.34 | 5.67 | 26.5 | 0 |
| `update` | conflicting | 2.5 | 8 | 39 | 201 | 251 | 39.7 | 5.43 | 173 | 11.7 | 6.86 | 5.61 | 25.2 | 0 |
| `update` | conflicting | 2.5 | 32 | 38.7 | 816 | 910 | 39 | 7.04 | 797 | 12.3 | 6.66 | 5.63 | 25.6 | 0 |
| `update` | graphs | 0 | 1 | 200 | 4.82 | 7.48 | 272 | 0.23 | 0.5 | 1.12 | 1.4 | 0.36 | 3.67 | 0 |
| `update` | graphs | 0 | 8 | 594 | 13.1 | 28.4 | 106 | 1.79 | 1.83 | 3.69 | 2.94 | 2.17 | 9.46 | 0 |
| `update` | graphs | 0 | 32 | 591 | 49.4 | 103 | 26.6 | 8.16 | 8.32 | 18.4 | 10.1 | 8.46 | 37.6 | 0 |
| `update` | graphs | 0.5 | 1 | 79.5 | 12 | 30.4 | 115 | 1.37 | 1.73 | 3.5 | 2.7 | 1.56 | 8.73 | 0 |
| `update` | graphs | 0.5 | 8 | 475 | 16.2 | 31.5 | 85.3 | 2.14 | 2.51 | 5.06 | 3.5 | 2.32 | 11.7 | 0 |
| `update` | graphs | 0.5 | 32 | 590 | 46.5 | 107 | 26.7 | 8.51 | 8.71 | 17.9 | 10 | 8.82 | 37.4 | 0 |
| `update` | graphs | 2.5 | 1 | 26.5 | 37.1 | 86.2 | 38.9 | 5.47 | 5.77 | 11.9 | 7.07 | 5.62 | 25.7 | 0 |
| `update` | graphs | 2.5 | 8 | 215 | 36.2 | 78.3 | 39.4 | 5.56 | 5.72 | 12 | 6.74 | 5.81 | 25.4 | 0 |
| `update` | graphs | 2.5 | 32 | 598 | 52 | 76.6 | 27.3 | 8.31 | 8.7 | 17.8 | 9.71 | 8.51 | 36.7 | 0 |
| `create-10` | independent | 0 | 1 | 87.9 | 11.1 | 19.1 | 100 | 0.25 | 0.46 | 5.77 | 3.38 | 0.37 | 10 | 0 |
| `create-10` | independent | 0 | 8 | 86.2 | 89.9 | 176 | 87.8 | 0.38 | 80.4 | 6.68 | 3.74 | 0.41 | 11.4 | 0 |
| `create-10` | independent | 0 | 32 | 83.5 | 373 | 553 | 85.2 | 0.42 | 376 | 7.1 | 3.62 | 0.43 | 11.7 | 0 |
| `create-10` | independent | 0.5 | 1 | 30.4 | 31.7 | 96.6 | 34.2 | 1.3 | 1.74 | 20.2 | 7.05 | 1.43 | 29.3 | 0 |
| `create-10` | independent | 0.5 | 8 | 34.8 | 222 | 297 | 34.6 | 1.54 | 202 | 20 | 6.64 | 1.67 | 28.9 | 0 |
| `create-10` | independent | 0.5 | 32 | 34.2 | 971 | 1,134 | 34.1 | 3.54 | 911 | 19.7 | 7.46 | 1.59 | 29.4 | 0 |
| `create-10` | independent | 2.5 | 1 | 9.5 | 103 | 159 | 10.8 | 5.42 | 6.46 | 67.1 | 18.9 | 5.58 | 92.4 | 0 |
| `create-10` | independent | 2.5 | 8 | 9.85 | 824 | 907 | 9.91 | 5.82 | 701 | 73.3 | 20.7 | 5.77 | 101 | 0 |
| `create-10` | independent | 2.5 | 32 | 10 | 2,230 | 3,262 | 10.1 | 17.9 | 2,005 | 71.5 | 21.1 | 5.76 | 99.4 | 0 |
| `create-10` | graphs | 0 | 1 | 70.2 | 14.4 | 57.7 | 73.9 | 0.25 | 0.58 | 8.28 | 4.16 | 0.44 | 13.5 | 0 |
| `create-10` | graphs | 0 | 8 | 177 | 41 | 101 | 24.9 | 2.36 | 2.5 | 27.7 | 9.41 | 2.57 | 40.2 | 0 |
| `create-10` | graphs | 0 | 32 | 216 | 140 | 286 | 7.53 | 8.56 | 8.39 | 91 | 31.4 | 9.99 | 133 | 0 |
| `create-10` | graphs | 0.5 | 1 | 30.7 | 31.1 | 97.9 | 34.6 | 1.31 | 1.6 | 20.1 | 6.75 | 1.44 | 28.9 | 0 |
| `create-10` | graphs | 0.5 | 8 | 168 | 43.4 | 81.8 | 23.8 | 2.39 | 2.55 | 29.7 | 9.5 | 2.34 | 42 | 0 |
| `create-10` | graphs | 0.5 | 32 | 185 | 152 | 309 | 6.55 | 9.71 | 9.65 | 106 | 35.9 | 10.7 | 153 | 0 |
| `create-10` | graphs | 2.5 | 1 | 9.15 | 106 | 174 | 10.4 | 5.48 | 5.79 | 69.9 | 19.4 | 5.61 | 95.9 | 0 |
| `create-10` | graphs | 2.5 | 8 | 77 | 100 | 166 | 11 | 5.9 | 5.99 | 64.7 | 20.4 | 5.62 | 91.2 | 0 |
| `create-10` | graphs | 2.5 | 32 | 223 | 143 | 185 | 7.85 | 8.58 | 8.6 | 88.2 | 29.8 | 8.95 | 127 | 0 |
| `create-plain` | independent | 0 | 1 | 2,490 | 0.4 | 0.65 | – | – | – | – | – | – | – | 0 |
| `create-plain` | independent | 0 | 8 | 9,233 | 0.89 | 1.64 | – | – | – | – | – | – | – | 0 |
| `create-plain` | independent | 0 | 32 | 9,267 | 3.11 | 7.26 | – | – | – | – | – | – | – | 0 |
| `create-plain` | independent | 0.5 | 1 | 603 | 1.61 | 2.08 | – | – | – | – | – | – | – | 0 |
| `create-plain` | independent | 0.5 | 8 | 5,273 | 1.49 | 2.23 | – | – | – | – | – | – | – | 0 |
| `create-plain` | independent | 0.5 | 32 | 8,991 | 3.69 | 6.43 | – | – | – | – | – | – | – | 0 |
| `create-plain` | independent | 2.5 | 1 | 172 | 5.81 | 6.2 | – | – | – | – | – | – | – | 0 |
| `create-plain` | independent | 2.5 | 8 | 1,333 | 5.77 | 7.87 | – | – | – | – | – | – | – | 0 |
| `create-plain` | independent | 2.5 | 32 | 5,428 | 5.73 | 8.66 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 0 | 1 | 837 | 1.18 | 1.83 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 0 | 8 | 1,849 | 3.67 | 8.5 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 0 | 32 | 2,042 | 14.6 | 31.1 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 0.5 | 1 | 285 | 3.48 | 4.25 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 0.5 | 8 | 1,880 | 4.12 | 6.78 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 0.5 | 32 | 2,050 | 13.3 | 32.4 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 2.5 | 1 | 81.3 | 12 | 13.2 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 2.5 | 8 | 700 | 11.4 | 12.5 | – | – | – | – | – | – | – | 0 |
| `update-plain` | independent | 2.5 | 32 | 2,035 | 15.7 | 21.8 | – | – | – | – | – | – | – | 0 |
| `update-plain` | conflicting | 0 | 1 | 977 | 1.01 | 1.48 | – | – | – | – | – | – | – | 0 |
| `update-plain` | conflicting | 0 | 8 | 395 | 2.4 | 51.6 | – | – | – | – | – | – | – | 247 |
| `update-plain` | conflicting | 0 | 32 | 189 | 4.97 | 219 | – | – | – | – | – | – | – | 316 |
| `update-plain` | conflicting | 0.5 | 1 | 304 | 3.28 | 3.96 | – | – | – | – | – | – | – | 0 |
| `update-plain` | conflicting | 0.5 | 8 | 238 | 4.11 | 67.5 | – | – | – | – | – | – | – | 232 |
| `update-plain` | conflicting | 0.5 | 32 | 142 | 6.34 | 231 | – | – | – | – | – | – | – | 318 |
| `update-plain` | conflicting | 2.5 | 1 | 81.5 | 12 | 13 | – | – | – | – | – | – | – | 0 |
| `update-plain` | conflicting | 2.5 | 8 | 91.4 | 54.1 | 145 | – | – | – | – | – | – | – | 51 |
| `update-plain` | conflicting | 2.5 | 32 | 65.2 | 16.4 | 280 | – | – | – | – | – | – | – | 264.5 |

## SQLite, one-row query against registered kinds: thousand instructions

| Query | 5 kinds | 50 kinds | 500 kinds |
| --- | ---: | ---: | ---: |
| rebuilt | 279 | 323 | 807 |
| prepared | 80.9 | 81.4 | 73.9 |
| getById | 69.9 | 73.3 | 70.5 |
| rebuilt, identity on | 260 | 303 | 806 |
| prepared, identity on | 75.9 | 78.5 | 75.2 |
| getById, identity on | 71.2 | 69.9 | 69.2 |

## JSON passes over each document, sqlite

| Workload | Serialized | Parsed | Serialized, history | Parsed, history |
| --- | ---: | ---: | ---: | ---: |
| `node-create` | 1.01 | 1 | 1.01 | 1 |
| `unique-create` | 1 | 1 | 1 | 1 |
| `node-update` | 1 | 4 | 1 | 4 |
| `node-cas` | 2.01 | 1 | 2.01 | 1 |
| `node-delete` | 0.01 | 0 | 0.01 | 0 |
| `edge-create` | 0 | 0 | 0 | 0 |
| `edge-delete` | 0 | 0 | 0 | 0 |
| `point-read` | 0 | 1 | 0 | 1 |
| `endpoint-read` | 0 | 0.03 | 0 | 0.03 |
| `tx-empty` | 0 | 0 | 0 | 0 |
| `tx-create-1` | 1.01 | 1 | 1.01 | 1 |
| `tx-create-10` | 1.01 | 1 | 1.01 | 1 |
| `batch-1` | 2.03 | 1 | 2.03 | 1 |
| `batch-10` | 2.03 | 1 | 2.03 | 1 |
| `batch-100` | 2.03 | 1 | 2.03 | 1 |

## JSON passes over each document, postgres

| Workload | Serialized | Parsed | Serialized, history | Parsed, history |
| --- | ---: | ---: | ---: | ---: |
| `node-create` | 1.01 | 1 | 2.02 | 1 |
| `unique-create` | 1 | 1 | 2.01 | 1 |
| `node-update` | 4 | 2 | 3.01 | 2 |
| `node-cas` | 2.01 | 1 | 3.02 | 1 |
| `node-delete` | 0.01 | 1 | 1.02 | 3 |
| `edge-create` | 0 | 0 | 0.01 | 0 |
| `edge-delete` | 0 | 0 | 0.01 | 0.01 |
| `point-read` | 0 | 1 | 0 | 1 |
| `endpoint-read` | 0 | 0.03 | 0 | 0.03 |
| `tx-empty` | 0 | 0 | 0 | 0 |
| `tx-create-1` | 1.01 | 1 | 2.02 | 1 |
| `tx-create-10` | 1.01 | 1 | 2.01 | 1 |
| `batch-1` | 1.05 | 1 | 3.04 | 1 |
| `batch-10` | 1.05 | 1 | 3.03 | 1 |
| `batch-100` | 1.05 | 1 | 3.03 | 1 |
