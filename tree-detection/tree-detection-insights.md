# Tree detection from Laserdata Skog: insights

- The two COPC files over Hammarby Sjöstad are only 82 MB and 129 MB (2.5 km tiles, not the 1.3 GB
  10 km ones). Downloading them whole is simpler than ranged octree reads and gives full density
  (2.6 points/m²) with return numbers and intensity, which the app's LDR1 tiles drop.
- The scan is from 23 March 2021: leaf-off. Trees still return several echoes per pulse. Of the
  unclassified points 2 m or more above ground and outside OSM footprints, only 2.8% are single
  returns, and those sit almost entirely on roofs OSM does not have. A local single-return share
  above 0.5 is a reliable "unmapped hard surface" test.
- Ground-class points (class 2) are dense enough under bare trees for a 1 m terrain grid; Mapterhorn
  was not needed.
- What passes for a tree without filtering: facade and eave edges just outside the footprint buffer,
  tram catenary, street lamps, boat masts at piers, and tall slender masts and cranes (a 58 m "tree"
  on Hammarbybacken). Each has its own rule in `scripts/s3_trees.py`.
- OSM has 127 `natural=tree` nodes in the box; 95 match a detected crown, 32 do not (planted after
  2021, too small, or misplaced).
- The artifact host does not serve `.bin`. Binary point data travels as an unfiltered greyscale PNG
  and is unpacked in the page with `DecompressionStream("deflate")`.
