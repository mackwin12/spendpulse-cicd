pipeline {
    agent any
    parameters {
        string(name: 'RELEASE_TAG', defaultValue: 'v1.0', description: 'Git tag to deploy (e.g. v1.0)')
    }
    stages {
        stage('Deploy Multi-DB Stack') {
            steps {
                sh 'docker compose up -d --build'
            }
        }
        stage('Verify All 3 Databases') {
            steps {
                sh '''
                sleep 8
                curl -fsS http://localhost:3000/api/health
                '''
            }
        }
    }
}