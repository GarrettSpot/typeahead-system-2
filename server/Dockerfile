FROM node:18
WORKDIR /app
RUN apt-get update && apt-get install -y build-essential python3 libsqlite3-dev && rm -rf /var/lib/apt/lists/*
COPY server/package*.json ./
RUN npm install
COPY server/. ./
# copy client static files into image
COPY client ./client
# copy main dataset into image
COPY data ./data
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["npm", "start"]
